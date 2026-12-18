/**
 * doc-references.ts —— 文档是否还被「其他事件」引用的统一判据
 *
 * 为什么单独成文件：三处需要同一判据，此前各写一份且口径不一致：
 *   · `sink-disposition`：删除沉淀文档前判定「只解绑不删」（D8），原实现只扫文档所在库；
 *   · `deletion-plan`：删除事件前的跨事件引用告警，原实现同样只扫文档所在库；
 *   · `refs-service`：移除引用后判断文档是否成孤立文档（释放可见性 override），已实现跨库扫描。
 *
 * 数据布局（决定必须跨库）：
 *   · 参考文档存在**事件所在库**的 `.events/{eventId}.refs.json`，条目用 `sourceScope`
 *     指向被引文档的真实库 —— 引用事件在别的库时，只扫文档库必然漏掉；
 *   · 关联文档是 `Relation.eventId` 指向事件（绑定要求同库），与 refs 是两套独立关系。
 *
 * 失败语义：读某个库的事件目录失败时按「仍被引用」处理 ——
 * 宁可保留 / 只解绑，也不要在拿不准时把别人正用着的文档删掉。
 */

import fs from 'node:fs';

import { loadGroupCache } from '../group-cache.js';
import { listAllScopes } from '../scope.js';
import { readRefs } from './refs-store.js';
import { getEventsDir } from './store.js';

export interface OtherEventExclusion {
  /** 当前事件 id（自身引用不算「其他事件」） */
  eventId?: string;
  /** 当前事件所在库；省略时按 eventId 全局跳过（事件 id 全局唯一） */
  eventScope?: string;
}

/**
 * 文档是否还被其他事件引用（作为成员或参考文档）。
 *
 * @param docScope 文档实际所在库
 */
export function isReferencedByOtherEvent(
  docScope: string,
  group: string,
  name: string,
  exclude?: OtherEventExclusion,
): boolean {
  // ① 作为别的事件的关联文档：Relation.eventId 写在文档自己的分片里
  try {
    const rel = loadGroupCache(docScope, group)?.hot_relations.find((r) => r.text === name);
    if (rel?.eventId && rel.eventId !== exclude?.eventId) return true;
  } catch {
    /* 读不到分片按「仍被引用」处理：不在拿不准时删除 */
    return true;
  }

  // ② 作为别的事件的参考文档：refs 落在事件库，被引文档可能跨库，必须扫全部库
  let scopes: string[];
  try {
    scopes = [...new Set([docScope, ...listAllScopes()])];
  } catch {
    scopes = [docScope];
  }
  for (const s of scopes) {
    try {
      const dir = getEventsDir(s);
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.refs.json')) continue;
        const eventId = file.replace(/\.refs\.json$/, '');
        const isSelf = exclude?.eventId !== undefined
          && eventId === exclude.eventId
          && (exclude.eventScope === undefined || s === exclude.eventScope);
        if (isSelf) continue;
        const list = readRefs(s, eventId);
        if (list.some(
          (r) => r.group === group && r.name === name && (r.sourceScope ?? s) === docScope,
        )) return true;
      }
    } catch {
      /* 某个库读不到按「仍被引用」处理：不在拿不准时删除 */
      return true;
    }
  }
  return false;
}
