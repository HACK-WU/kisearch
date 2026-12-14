/**
 * dir-agents.ts —— 「目录描述」= `KIAGENTS.md` 的唯一读写点（2026-12-14 · AI 资源 R2/R3）
 *
 * ═══ 它是什么 ═══
 * 给「某个可读代码目录」配一段人类可读的说明（目录干什么、结构怎么分、改动先看哪），
 * 让 AI 在第一次读源码前就知道该往哪看。类似仓库里的 `AGENTS.md`，但**按目录**挂、
 * 可被人与 AI 共同维护。
 *
 * ═══ 落点与优先级（改动前先读）═══
 * · **目录本地** `{dir}/KIAGENTS.md` 存在 ⇒ **优先它**，且**只读不写**（不污染用户仓库）；
 * · 否则读知识库里的同名文档：主目录 `group=''`、关联资源 `group=<资源名>`，`relation='KIAGENTS'`。
 *   两份都缺 ⇒ `source: 'none'`（注入时只给根标签，不注入空标题）。
 *
 * ═══ 写入为什么走 `executeSyncRelation` ═══
 * 它一次做完「组树补建 / KB / 分片 / 向量 / FTS」，正好满足"描述要能被检索"的口径；
 * 自己拼一条写链路必然漏掉其中一步，且会与导入侧的分片口径漂移。
 *
 * ═══ 边界 ═══
 * · 读本地文件有上限（{@link DIR_AGENTS_FILE_MAX_BYTES}），超限截断并标记，不整份塞进上下文；
 * · 写知识库有长度上限（{@link DIR_AGENTS_MAX_CHARS}），超限 fail-loud（不静默截断用户输入）；
 * · 本模块**不做** AI 生成（生成在后续切片，走 `streamChat` 一次性调用），只负责存取。
 */

import fs from 'node:fs';
import path from 'node:path';

import { executeGetModuleInfoLocal } from '../get-module-info.js';
import { ROOT_GROUP_KEY } from './import-path.js';
import { RESOURCE_NAME_MAX_CHARS, resourceGroupName } from './resource-name.js';
import { executeSyncRelation } from '../sync-relation.js';
import type { KiConfig } from './config.js';

/** 知识库里的文件名（同时也是 relation 名） */
export const DIR_AGENTS_RELATION = 'KIAGENTS';

/** 本地 `KIAGENTS.md` 读取上限：超出只取前 N 字节并标记截断 */
export const DIR_AGENTS_FILE_MAX_BYTES = 64 * 1024;

/** 写入知识库的正文上限：超限 fail-loud（截断用户输入比报错更糟） */
export const DIR_AGENTS_MAX_CHARS = 32_000;

export type DirAgentsKind = 'primary' | 'resource';

export interface DirAgentsTarget {
  kind: DirAgentsKind;
  /** `kind='resource'` 时的资源名；主目录不需要 */
  resource?: string;
}

export type DirAgentsSource = 'local' | 'kb' | 'none';

export interface ReadDirAgentsResult {
  /** `local` = 目录本地文件（只读）；`kb` = 知识库文档；`none` = 都没有 */
  source: DirAgentsSource;
  /** 正文（`none` 时为空串） */
  content: string;
  /** 本地文件被截断（超过读取上限） */
  truncated?: boolean;
  /** 本地文件读失败但知识库有副本时的原因（给界面展示，不阻断） */
  note?: string;
  /** 知识库文档身份：主目录 group=''，关联资源 group=<资源名> */
  group: string;
  relation: string;
}

export { RESOURCE_NAME_MAX_CHARS, resourceGroupName };

/** 目标 → 知识库 group（主目录为空串 = 根，与 `ki import` 的根目录口径一致） */
export function dirAgentsGroup(target: DirAgentsTarget): string {
  if (target.kind === 'primary') return '';
  const name = target.resource === undefined ? null : resourceGroupName(target.resource);
  if (name === null) throw new Error(`资源名非法：${target.resource ?? '(空)'}`);
  return name;
}

/** 读本地 `{dir}/KIAGENTS.md`；不存在返回 null，读失败返回 note（由调用方回落知识库） */
function readLocalAgents(dir: string): { content: string; truncated: boolean; note?: string } | null {
  const file = path.join(dir, 'KIAGENTS.md');
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null; // 不存在是正常状态，不是错误
  }
  if (!stat.isFile()) {
    return { content: '', truncated: false, note: 'KIAGENTS.md 不是普通文件，已改用知识库副本' };
  }
  try {
    if (stat.size > DIR_AGENTS_FILE_MAX_BYTES) {
      const buf = Buffer.alloc(DIR_AGENTS_FILE_MAX_BYTES);
      const fd = fs.openSync(file, 'r');
      try {
        const read = fs.readSync(fd, buf, 0, DIR_AGENTS_FILE_MAX_BYTES, 0);
        return { content: buf.subarray(0, read).toString('utf-8'), truncated: true };
      } finally {
        fs.closeSync(fd);
      }
    }
    return { content: fs.readFileSync(file, 'utf-8'), truncated: false };
  } catch (err) {
    return { content: '', truncated: false, note: `KIAGENTS.md 读取失败：${(err as Error).message}（已改用知识库副本）` };
  }
}

/**
 * 读取某个目录的描述：**本地文件优先**，其次知识库副本。
 *
 * @param dir 目录绝对路径（主目录 = `shared.targetDirs.byScope[scope]`；资源 = 资源自己的目录）
 */
export async function readDirAgents(args: {
  scope: string;
  dir: string;
  target: DirAgentsTarget;
}): Promise<ReadDirAgentsResult> {
  const group = dirAgentsGroup(args.target);
  const base = { group, relation: DIR_AGENTS_RELATION };

  const local = readLocalAgents(args.dir);
  if (local !== null && local.content.trim().length > 0) {
    return {
      ...base,
      source: 'local',
      content: local.content,
      ...(local.truncated ? { truncated: true } : {}),
    };
  }

  let note = local?.note;
  try {
    /*
     * 两个口径缺一不可：
     * · **根目录的存储键是 `__root__`**（写入时 group='' 由 `sync-relation` 归一），
     *   读根时必须用它，否则永远"读不到自己刚写的那篇"；
     * · `noVectorFallback`：这里只读一个确定的 group+relation，走语义兜底会去开向量库，
     *   既慢（实测一次 50s 级）又可能命中同名文档 —— 读不到就是没有。
     */
    const kb = await executeGetModuleInfoLocal(
      { scope: args.scope, group: group === '' ? ROOT_GROUP_KEY : group, relation: DIR_AGENTS_RELATION },
      { noVectorFallback: true },
    );
    const content = typeof (kb as { content?: unknown }).content === 'string'
      ? (kb as { content: string }).content
      : '';
    if ((kb as { ok?: unknown }).ok === true && content.trim().length > 0) {
      return {
        ...base,
        source: 'kb',
        content,
        ...(note !== undefined ? { note } : {}),
      };
    }
  } catch (err) {
    note = note ?? `知识库副本读取失败：${(err as Error).message}`;
  }

  // 本地文件存在但为空 → 仍算"有本地文件"（告诉调用方"这里确实没有说明"），
  // 与"完全没有"分开，界面据此显示不同引导。
  if (local !== null && local.content.trim().length === 0) {
    return { ...base, source: 'local', content: '', ...(note !== undefined ? { note } : {}) };
  }

  return { ...base, source: 'none', content: '', ...(note !== undefined ? { note } : {}) };
}

export interface WriteDirAgentsOk {
  ok: true;
  group: string;
  relation: string;
  /** 字符数（回执给界面显示，避免"存了但看起来没变"的错觉） */
  chars: number;
}

export interface WriteDirAgentsFail {
  ok: false;
  code: 'DIR_AGENTS_INVALID' | 'DIR_AGENTS_WRITE_FAILED';
  error: string;
}

/**
 * 写入知识库副本（**只写知识库，绝不写用户目录里的文件**）。
 *
 * 写入后即可被检索（`executeSyncRelation` 默认写 dense 向量 + FTS），
 * 因此"改一次描述"会产生一次向量写入 —— 这是用户拍板的代价（R2：描述要能检索）。
 */
export async function writeDirAgents(args: {
  config?: KiConfig;
  scope: string;
  target: DirAgentsTarget;
  content: string;
}): Promise<WriteDirAgentsOk | WriteDirAgentsFail> {
  const content = args.content.trim();
  if (content.length === 0) {
    return { ok: false, code: 'DIR_AGENTS_INVALID', error: '描述不能为空（不再需要这份说明时，移除目录映射即可）' };
  }
  if (content.length > DIR_AGENTS_MAX_CHARS) {
    return {
      ok: false,
      code: 'DIR_AGENTS_INVALID',
      error: `描述过长（${content.length} 字符，上限 ${DIR_AGENTS_MAX_CHARS}）`,
    };
  }

  let group: string;
  try {
    group = dirAgentsGroup(args.target);
  } catch (err) {
    return { ok: false, code: 'DIR_AGENTS_INVALID', error: (err as Error).message };
  }

  const result = await executeSyncRelation({
    scope: args.scope,
    group,
    relation: DIR_AGENTS_RELATION,
    moduleInfo: content,
  });
  if (!result.ok) {
    return {
      ok: false,
      code: 'DIR_AGENTS_WRITE_FAILED',
      error: result.error ?? '写入知识库失败',
    };
  }
  return { ok: true, group, relation: DIR_AGENTS_RELATION, chars: content.length };
}
