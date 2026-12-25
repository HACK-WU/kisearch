/**
 * 通用 settings.json hooks 合并/摘除工具（事件键与 matcher 由具体 agent 模块以 spec 传入）。
 */

import { ClientError } from '../../errors.js';

export interface HookEventSpec {
  /** 宿主配置中的 hook 事件键（如各 agent 自己的事件名） */
  key: string;
  timeout: number;
  /** 传入则该组带 matcher 字段（例如传空字符串 '' 表示全匹配） */
  matcher?: string;
}

function stripOwnedGroups(list: unknown, ownedPredicate: (command: string) => boolean): unknown[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) {
    throw new ClientError('CONFIG_INVALID', 'settings.json 的 hook 事件配置不是数组，拒绝覆盖', '为避免丢失原有配置已中止写入，请先检查 settings.json');
  }
  const kept: unknown[] = [];
  for (const group of list) {
    if (!group || typeof group !== 'object') {
      kept.push(group);
      continue;
    }
    const g = { ...(group as Record<string, unknown>) };
    if (g.hooks !== undefined && !Array.isArray(g.hooks)) {
      throw new ClientError('CONFIG_INVALID', 'settings.json 内某组 hooks 不是数组，拒绝覆盖', '为避免丢失原有配置已中止写入');
    }
    if (Array.isArray(g.hooks)) {
      const hadHooksBefore = g.hooks.length > 0;
      const filtered = g.hooks.filter((h) => {
        const cmd = h && typeof h === 'object' ? (h as Record<string, unknown>).command : '';
        if (typeof cmd !== 'string') return true;
        return !ownedPredicate(cmd);
      });
      g.hooks = filtered;
      // 只清理因摘除本工具命令而变空的组；用户原本就存在的空 hooks 组原样保留
      if (filtered.length > 0 || !hadHooksBefore) kept.push(g);
    } else {
      kept.push(g);
    }
  }
  return kept;
}

/**
 * 把 specs 对应事件下的「自有条目」替换为当前给定命令集合（commandByEvent[key] 为空时不补回该事件）。
 * 只动 specs 声明的事件键；其它事件键与顶层其它字段原样保留。
 */
export function mergeAgentSettingsHooks(
  existingText: string,
  specs: readonly HookEventSpec[],
  commandByEvent: Record<string, string>,
  ownedPredicate: (command: string) => boolean,
): { text: string; changed: boolean } {
  let root: Record<string, unknown> = {};
  if (existingText.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingText);
    } catch {
      throw new ClientError('CONFIG_INVALID', 'settings.json 不是合法 JSON：拒绝覆盖', '请先修复该 JSON 文件后再执行安装');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ClientError('CONFIG_INVALID', 'settings.json 顶层不是 JSON 对象，拒绝覆盖', '请检查 settings.json 格式');
    }
    root = parsed as Record<string, unknown>;
  }

  if (root.hooks !== undefined && (root.hooks === null || typeof root.hooks !== 'object' || Array.isArray(root.hooks))) {
    throw new ClientError('CONFIG_INVALID', 'settings.json 的 hooks 字段不是对象，拒绝覆盖', '为避免静默清空原有 hooks 已中止写入');
  }
  const hooksObj: Record<string, unknown> = root.hooks
    ? { ...(root.hooks as Record<string, unknown>) }
    : {};

  for (const spec of specs) {
    const cmd = commandByEvent[spec.key];
    // 摘除模式下不凭空创建原文件没有的事件空数组键（不动用户未配置的事件）
    if (hooksObj[spec.key] === undefined && !cmd) continue;
    hooksObj[spec.key] = stripOwnedGroups(hooksObj[spec.key], ownedPredicate);
    if (!cmd) continue;
    const group: Record<string, unknown> = { hooks: [{ type: 'command', command: cmd, timeout: spec.timeout }] };
    if (spec.matcher !== undefined) group.matcher = spec.matcher;
    (hooksObj[spec.key] as unknown[]).push(group);
  }

  const nextRoot = { ...root, hooks: hooksObj };
  const text = `${JSON.stringify(nextRoot, null, 2)}\n`;
  return { text, changed: text !== existingText };
}
