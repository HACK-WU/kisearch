/**
 * rules/lifecycle.ts —— 规则的读取处理、写入校验、容量淘汰与 GC（S-01 · 规则内核）。
 *
 * 设计锚点：`.requirements/ai-rules/AI_RULES_S01_KERNEL_DESIGN.md` §3、§5、§6
 *
 * 全局约束：
 *   · 不做权限判定、不展开视图——调用方传入**已鉴权的物理 scope 列表**；
 *   · 读路径只过滤过期，不写盘；GC 才做物理删除；
 *   · 所有写操作必须在 `withRulesLock()` 内完成（读—改—写）；
 *   · AI 规则只按“条数”淘汰，人工规则只按“每 scope 2000 字”限制。
 */

import crypto from 'node:crypto';

import type { KiConfig } from '../config.js';
import { rulesLog } from './log.js';
import { builtinRuleById } from './builtin.js';
import { readRules, withRulesLock, writeRules } from './store.js';
import {
  AI_RULES_HARD_CAP,
  AI_SOFT_CAP,
  GC_THROTTLE_MS,
  GLOBAL_RULE_SCOPE,
  MAX_INJECT_CHARS,
  MAX_RULE_CHARS,
  MAX_SCOPE_HUMAN_CHARS,
  RulesError,
  type LoadedRules,
  type RuleRecord,
  type RulesFile,
} from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** 进程内 GC 节流：scope → 上次 GC 时间戳（ms） */
const lastGcAt = new Map<string, number>();

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function newRuleId(): string {
  return `r_${crypto.randomBytes(4).toString('hex')}`;
}

function validateText(raw: string): string {
  // 规则是单行约定：换行会破坏规则段的列表/标题结构，写入时归一为空格
  const text = typeof raw === 'string' ? raw.replace(/[\r\n]+/g, ' ').trim() : '';
  if (text.length === 0) {
    throw new RulesError('RULE_TEXT_INVALID', '规则正文不能为空');
  }
  if (text.length > MAX_RULE_CHARS) {
    throw new RulesError('RULE_TEXT_INVALID', `规则正文最多 ${MAX_RULE_CHARS} 字，实际 ${text.length} 字`);
  }
  return text;
}

function validateExpiresAt(raw: string | null, nowMs: number): string | null {
  if (raw === null) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new RulesError('RULE_EXPIRY_INVALID', `有效期不是合法时间：${String(raw)}`);
  }
  if (ms <= nowMs) {
    throw new RulesError('RULE_EXPIRY_INVALID', '有效期必须晚于当前时间；续期请选择未来时间');
  }
  return iso(ms);
}

function isExpired(rule: RuleRecord, nowMs: number): boolean {
  if (rule.source !== 'human' || rule.expiresAt === null) return false;
  const at = Date.parse(rule.expiresAt);
  return Number.isFinite(at) && at <= nowMs;
}

function humanChars(file: RulesFile, scope: string): number {
  let total = 0;
  for (const rule of file.rules) {
    if (rule.scope === scope && rule.source === 'human' && rule.builtin !== true) total += rule.text.length;
  }
  return total;
}

function aiRulesOf(file: RulesFile, scope: string): RuleRecord[] {
  return file.rules.filter((r) => r.scope === scope && r.source === 'ai');
}

function ageMs(rule: RuleRecord, nowMs: number): number {
  const at = Date.parse(rule.createdAt);
  if (!Number.isFinite(at)) return 0; // 时间坏掉时不淘汰，避免误删
  return nowMs - at;
}

function oldestFirst(a: RuleRecord, b: RuleRecord): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt);
}

function quotaError(scope: string, next: number): RulesError {
  const name = scope === GLOBAL_RULE_SCOPE ? '全局规则' : `知识库「${scope}」`;
  return new RulesError(
    'RULE_SCOPE_QUOTA',
    `${name}的人工规则总字数将达 ${next}，超过上限 ${MAX_SCOPE_HUMAN_CHARS}`,
  );
}

/**
 * 读取多个 scope 的规则并处理为可直接注入的形状。
 *
 * 参数：
 *   config — 运行时配置
 *   scopes — 已鉴权的物理 scope 列表（顺序影响并集顺序）
 *   opts.now — 判定过期的时间基准，缺省 `new Date()`
 *   opts.maxChars — 注入正文字符上限，缺省 `MAX_INJECT_CHARS`
 * 返回：`LoadedRules` — byScope / total / truncated / chars
 * 异常：不抛；文件损坏时按空规则处理
 * 预期行为：
 *   1. `GLOBAL_RULE_SCOPE` 固定置于最前（全局规则对所有库生效；调用方无需感知）
 *   2. 逐个 scope 取规则：human 过滤 `expiresAt < now`；ai 不过滤时间
 *   3. 每个 scope 内排序：human 在前，其次 `createdAt` 倒序
 *   4. 跨 scope 按 `text.trim()` 去重（保留先出现的 ⇒ 全局优先于同名库规则）
 *   5. 按 `maxChars` 截断，记录 `truncated` 与 `chars`
 * 设计文档：§ S-01 §5.1 / §6 / §7
 */
export function loadRulesForScopes(
  config: KiConfig,
  scopes: string[],
  opts?: { now?: Date; maxChars?: number },
): LoadedRules {
  const file = readRules(config);
  const nowMs = (opts?.now ?? new Date()).getTime();
  const rawMax = opts?.maxChars;
  const maxChars = rawMax === undefined || !Number.isFinite(rawMax)
    ? MAX_INJECT_CHARS
    : Math.max(0, Math.floor(rawMax));

  const flat: Array<{ scope: string; rule: RuleRecord }> = [];
  const seen = new Set<string>();

  // 全局规则先进：既是「全局优先」的去重次序，也让违规数据（人工把 __global__ 误传进 scopes）不重复计入
  const ordered = [GLOBAL_RULE_SCOPE, ...scopes.filter((s) => s !== GLOBAL_RULE_SCOPE)];

  for (const scope of ordered) {
    const scoped = file.rules
      .filter((r) => r.scope === scope && !isExpired(r, nowMs) && !(r.builtin === true && r.enabled === false))
      .sort((a, b) => {
        if (a.source !== b.source) return a.source === 'human' ? -1 : 1;
        return Date.parse(b.createdAt) - Date.parse(a.createdAt);
      });

    for (const rule of scoped) {
      const key = rule.text.trim();
      if (seen.has(key)) continue;
      seen.add(key);
      flat.push({ scope, rule });
    }
  }

  let chars = 0;
  let truncated = 0;
  const kept: typeof flat = [];
  for (const item of flat) {
    // 内置条目不占 4000 字注入总预算，也不参与截断（始终保留）
    if (item.rule.builtin === true) {
      kept.push(item);
      continue;
    }
    const len = item.rule.text.length;
    if (chars + len > maxChars) {
      truncated += 1;
      continue;
    }
    chars += len;
    kept.push(item);
  }

  const byScope = Object.create(null) as Record<string, RuleRecord[]>;
  for (const { scope, rule } of kept) {
    (byScope[scope] ??= []).push(rule);
  }

  return { byScope, total: flat.length, truncated, chars };
}

/**
 * 写入一条 AI 规则（含去重、容量淘汰、硬上限）。
 *
 * 参数：config、input（scope / text / createdBy）、now 可选
 * 返回：`{ rule, evicted, deduped }`
 * 异常：
 *   `RULE_TEXT_INVALID` — text 空 / 超 200 字
 *   `RULES_AI_HARD_CAP` — 淘汰后仍达到 100 条且无可淘汰项
 *   `RULES_BUSY` / `RULES_WRITE_FAILED`
 * 预期行为：
 *   1. 持锁 → 读 → 校验 text
 *   2. 同 scope 同 `text.trim()` 的 AI 规则已存在 → 直接返回 `deduped: true`
 *   3. 若 AI 条数 ≥ 20：删“age > 1 天”的最早项，直到 < 20
 *   4. 若淘汰后仍 ≥ 100 且无可淘汰项 → `RULES_AI_HARD_CAP`
 *   5. 插入新规则（`expiresAt: null`）→ 写盘 → 返回
 * 设计文档：§ S-01 §5.2 / §5.3 / §6
 */
export function addAiRule(
  config: KiConfig,
  input: { scope: string; text: string; createdBy: string },
  now?: Date,
): { rule: RuleRecord; evicted: RuleRecord[]; deduped: boolean } {
  const text = validateText(input.text);

  return withRulesLock(config, () => {
    const nowMs = (now ?? new Date()).getTime();
    const ts = iso(nowMs);
    const file = readRules(config);
    const ai = aiRulesOf(file, input.scope);

    const existing = ai.find((r) => r.text.trim() === text);
    if (existing) {
      return { rule: existing, evicted: [], deduped: true };
    }

    const evicted: RuleRecord[] = [];
    while (ai.length >= AI_SOFT_CAP) {
      const candidate = ai.filter((r) => ageMs(r, nowMs) > DAY_MS).sort(oldestFirst)[0];
      if (!candidate) break;
      const idx = file.rules.indexOf(candidate);
      if (idx < 0) break;
      file.rules.splice(idx, 1);
      const aiIdx = ai.indexOf(candidate);
      if (aiIdx >= 0) ai.splice(aiIdx, 1);
      evicted.push(candidate);
    }

    if (ai.length >= AI_RULES_HARD_CAP) {
      throw new RulesError(
        'RULES_AI_HARD_CAP',
        `知识库「${input.scope}」的 AI 规则已达 ${AI_RULES_HARD_CAP} 条硬上限，且暂无可淘汰项；请先删除旧规则`,
      );
    }

    const rule: RuleRecord = {
      id: newRuleId(),
      scope: input.scope,
      text,
      source: 'ai',
      expiresAt: null,
      createdAt: ts,
      updatedAt: ts,
      createdBy: input.createdBy,
    };
    file.rules.push(rule);
    writeRules(config, file);

    rulesLog('add', {
      who: input.createdBy,
      scope: input.scope,
      ruleId: rule.id,
      chars: text.length,
      evicted: evicted.length,
    });

    return { rule, evicted, deduped: false };
  });
}

/**
 * 新增一条人工规则。
 *
 * 参数：config、input（scope / text / expiresAt / createdBy）
 * 返回：新建的 `RuleRecord`
 * 异常：
 *   `RULE_TEXT_INVALID` — text 空 / 超 200 字
 *   `RULE_EXPIRY_INVALID` — `expiresAt` 非空且不是未来时间
 *   `RULE_SCOPE_QUOTA` — 该 scope 人工规则总字数将超 2000
 *   `RULES_BUSY` / `RULES_WRITE_FAILED`
 * 预期行为：持锁 → 读取 → 校验 text/expiresAt/配额 → 插入 → 原子写
 * 设计文档：§ S-01 §5.1 / §6
 */
export function createHumanRule(
  config: KiConfig,
  input: { scope: string; text: string; expiresAt: string | null; createdBy: string },
): RuleRecord {
  const text = validateText(input.text);

  return withRulesLock(config, () => {
    const nowMs = Date.now();
    const expiresAt = validateExpiresAt(input.expiresAt, nowMs);
    const file = readRules(config);
    const current = humanChars(file, input.scope);
    if (current + text.length > MAX_SCOPE_HUMAN_CHARS) {
      throw quotaError(input.scope, current + text.length);
    }

    const ts = iso(nowMs);
    const rule: RuleRecord = {
      id: newRuleId(),
      scope: input.scope,
      text,
      source: 'human',
      expiresAt,
      createdAt: ts,
      updatedAt: ts,
      createdBy: input.createdBy,
    };
    file.rules.push(rule);
    writeRules(config, file);

    rulesLog('add', {
      who: input.createdBy,
      scope: input.scope,
      ruleId: rule.id,
      chars: text.length,
    });
    return rule;
  });
}

/**
 * 修改一条人工规则（仅 text / expiresAt）。
 *
 * 参数：config、id、patch、actor
 * 返回：更新后的 `RuleRecord`
 * 异常：
 *   `RULE_NOT_FOUND` — id 不存在
 *   `RULE_NOT_HUMAN` — 目标是 AI 规则（AI 规则只能转永久或删除）
 *   `RULE_PATCH_EMPTY` — text 与 expiresAt 都没传
 *   `RULE_TEXT_INVALID` / `RULE_EXPIRY_INVALID` / `RULE_SCOPE_QUOTA`
 *   `RULES_BUSY` / `RULES_WRITE_FAILED`
 * 预期行为：持锁 → 定位 → 校验 patch 非空 → 重算配额 → 更新 `updatedAt` → 写盘
 * 内置条目：允许改 text（置 `edited`，按内容是否等于内置默认判定）；跳过配额校验；
 *   patch 里的 expiresAt 被忽略（内置条目永久有效）。
 * 设计文档：§ S-01 §5.1 / §6
 */
export function updateHumanRule(
  config: KiConfig,
  id: string,
  patch: { text?: string; expiresAt?: string | null },
  actor: string,
): RuleRecord {
  void actor;
  return withRulesLock(config, () => {
    const nowMs = Date.now();
    const file = readRules(config);
    const idx = file.rules.findIndex((r) => r.id === id);
    if (idx < 0) throw new RulesError('RULE_NOT_FOUND', `规则不存在：${id}`);
    const rule = file.rules[idx]!;
    if (rule.source !== 'human') {
      throw new RulesError('RULE_NOT_HUMAN', '这是 AI 规则：只能转永久或删除，不能直接编辑');
    }
    if (patch.text === undefined && patch.expiresAt === undefined) {
      throw new RulesError('RULE_PATCH_EMPTY', '至少提供 text 或 expiresAt 之一');
    }

    const isBuiltin = rule.builtin === true;
    const nextText = patch.text === undefined ? rule.text : validateText(patch.text);
    // 内置条目永远永久有效，不接受 expiresAt 改写
    const nextExpires = isBuiltin
      ? null
      : patch.expiresAt === undefined
        ? rule.expiresAt
        : validateExpiresAt(patch.expiresAt, nowMs);
    if (!isBuiltin) {
      const current = humanChars(file, rule.scope) - rule.text.length;
      if (current + nextText.length > MAX_SCOPE_HUMAN_CHARS) {
        throw quotaError(rule.scope, current + nextText.length);
      }
    }

    const updated: RuleRecord = {
      ...rule,
      text: nextText,
      expiresAt: nextExpires,
      ...(isBuiltin ? { edited: builtinEdited(rule.id, nextText) } : {}),
      updatedAt: iso(nowMs),
    };
    file.rules[idx] = updated;
    writeRules(config, file);
    return updated;
  });
}

/** 内置条目：正文是否仍等于代码默认（决定 `edited` 标记） */
function builtinEdited(id: string, text: string): boolean {
  const def = builtinRuleById(id);
  return def ? def.text !== text : true;
}

/**
 * 设置内置条目的启停（内置专用；普通规则无 `enabled` 语义）。
 *
 * 参数：config、id、enabled、actor
 * 返回：更新后的 `RuleRecord`
 * 异常：`RULE_NOT_FOUND` / `RULE_BUILTIN_LOCKED`（非内置）/ `RULES_BUSY` / `RULES_WRITE_FAILED`
 * 预期行为：持锁 → 定位 → 校验 builtin → 改 enabled → 写盘 → 返回
 */
export function setBuiltinRuleEnabled(
  config: KiConfig,
  id: string,
  enabled: boolean,
  actor: string,
): RuleRecord {
  return withRulesLock(config, () => {
    const file = readRules(config);
    const idx = file.rules.findIndex((r) => r.id === id);
    if (idx < 0) throw new RulesError('RULE_NOT_FOUND', `规则不存在：${id}`);
    const rule = file.rules[idx]!;
    if (rule.builtin !== true) {
      throw new RulesError('RULE_BUILTIN_LOCKED', '只有内置规则可以启停；普通规则请直接增删');
    }
    const updated: RuleRecord = { ...rule, enabled, updatedAt: iso(Date.now()) };
    file.rules[idx] = updated;
    writeRules(config, file);
    rulesLog('add', {
      who: actor,
      scope: rule.scope,
      ruleId: rule.id,
      chars: rule.text.length,
    });
    return updated;
  });
}

/**
 * 恢复内置条目的默认文案（`edited=false`，回到代码默认；不改 `enabled`）。
 *
 * 参数：config、id、actor
 * 返回：更新后的 `RuleRecord`
 * 异常：`RULE_NOT_FOUND` / `RULE_BUILTIN_LOCKED`（非内置）/ `RULES_BUSY` / `RULES_WRITE_FAILED`
 */
export function resetBuiltinRule(
  config: KiConfig,
  id: string,
  actor: string,
): RuleRecord {
  void actor;
  return withRulesLock(config, () => {
    const file = readRules(config);
    const idx = file.rules.findIndex((r) => r.id === id);
    if (idx < 0) throw new RulesError('RULE_NOT_FOUND', `规则不存在：${id}`);
    const rule = file.rules[idx]!;
    if (rule.builtin !== true) {
      throw new RulesError('RULE_BUILTIN_LOCKED', '只有内置规则可以恢复默认');
    }
    const def = builtinRuleById(id);
    const updated: RuleRecord = {
      ...rule,
      text: def ? def.text : rule.text,
      ...(def ? { name: def.name } : {}),
      edited: false,
      updatedAt: iso(Date.now()),
    };
    file.rules[idx] = updated;
    writeRules(config, file);
    return updated;
  });
}

/**
 * 把一条 AI 规则转为人工永久规则。
 *
 * 参数：config、id、actor
 * 返回：更新后的 `RuleRecord`（source='human'、expiresAt=null）
 * 异常：
 *   `RULE_NOT_FOUND` / `RULE_NOT_AI`
 *   `RULE_SCOPE_QUOTA` — 转永久后人工总字数将超 2000
 *   `RULES_BUSY` / `RULES_WRITE_FAILED`
 * 预期行为：持锁 → 定位 AI 规则 → 校验人工配额 → 改 source/expiresAt → 写盘
 * 设计文档：§ S-01 §5.1 / §6
 */
export function promoteAiRule(
  config: KiConfig,
  id: string,
  actor: string,
): RuleRecord {
  void actor;
  return withRulesLock(config, () => {
    const nowMs = Date.now();
    const file = readRules(config);
    const idx = file.rules.findIndex((r) => r.id === id);
    if (idx < 0) throw new RulesError('RULE_NOT_FOUND', `规则不存在：${id}`);
    const rule = file.rules[idx]!;
    if (rule.source !== 'ai') {
      throw new RulesError('RULE_NOT_AI', '只有 AI 规则可以转永久');
    }

    const current = humanChars(file, rule.scope);
    if (current + rule.text.length > MAX_SCOPE_HUMAN_CHARS) {
      throw quotaError(rule.scope, current + rule.text.length);
    }

    const updated: RuleRecord = {
      ...rule,
      source: 'human',
      expiresAt: null,
      updatedAt: iso(nowMs),
    };
    file.rules[idx] = updated;
    writeRules(config, file);
    return updated;
  });
}

/**
 * 写入一条人工永久规则（Agent 的 `ki_rule_add(permanent=true)` 落点）。
 *
 * 参数：config、input（scope / text / createdBy）、now 可选
 * 返回：`{ rule, deduped, promoted }`
 *   · `deduped`  — 同文本已存在，未新增记录
 *   · `promoted` — 已有记录被改为永久（AI 转人工 / 人工有期限转永久）
 * 异常：
 *   `RULE_TEXT_INVALID` — text 空 / 超 200 字
 *   `RULE_SCOPE_QUOTA` — 该 scope 人工规则总字数将超 2000
 *   `RULES_BUSY` / `RULES_WRITE_FAILED`
 * 预期行为（单次持锁内完成，**禁止**嵌套调用 createHumanRule / promoteAiRule）：
 *   1. 校验并归一 text
 *   2. 人工池同文本：已永久 → 幂等返回；有有效期 → 改为永久
 *   3. AI 池同文本 → 原地转人工永久（id 不变）
 *   4. 都没有 → 校验人工配额 → 新建
 * 设计文档：§ S-01 §5.1 / §6
 */
export function addPermanentRule(
  config: KiConfig,
  input: { scope: string; text: string; createdBy: string },
  now?: Date,
): { rule: RuleRecord; deduped: boolean; promoted: boolean } {
  const text = validateText(input.text);
  // 旧数据可能带换行（store 不归一、block 渲染时才归一）：比较前统一归一，避免重复永久规则
  const sameText = (raw: string): boolean => raw.replace(/[\r\n]+/g, ' ').trim() === text;

  return withRulesLock(config, () => {
    const nowMs = (now ?? new Date()).getTime();
    const ts = iso(nowMs);
    const file = readRules(config);

    const human = file.rules
      .filter((r) => r.scope === input.scope && r.source === 'human' && sameText(r.text))
      .sort(oldestFirst);

    if (human.length > 0) {
      const permanent = human.find((r) => r.expiresAt === null);
      if (permanent) return { rule: permanent, deduped: true, promoted: false };

      const current = human[0]!;
      const idx = file.rules.indexOf(current);
      const updated: RuleRecord = { ...current, expiresAt: null, updatedAt: ts };
      file.rules[idx] = updated;
      writeRules(config, file);
      rulesLog('add', {
        who: input.createdBy,
        scope: input.scope,
        ruleId: updated.id,
        chars: updated.text.length,
      });
      return { rule: updated, deduped: true, promoted: true };
    }

    const ai = aiRulesOf(file, input.scope).find((r) => sameText(r.text));
    const nextChars = humanChars(file, input.scope) + (ai ? ai.text.length : text.length);
    if (nextChars > MAX_SCOPE_HUMAN_CHARS) {
      throw quotaError(input.scope, nextChars);
    }

    const rule: RuleRecord = ai
      ? { ...ai, source: 'human', expiresAt: null, updatedAt: ts }
      : {
        id: newRuleId(),
        scope: input.scope,
        text,
        source: 'human',
        expiresAt: null,
        createdAt: ts,
        updatedAt: ts,
        createdBy: input.createdBy,
      };

    if (ai) {
      const idx = file.rules.indexOf(ai);
      file.rules[idx] = rule;
    } else {
      file.rules.push(rule);
    }
    writeRules(config, file);
    rulesLog('add', {
      who: input.createdBy,
      scope: input.scope,
      ruleId: rule.id,
      chars: rule.text.length,
    });
    return { rule, deduped: false, promoted: Boolean(ai) };
  });
}

/**
 * 按 id 删除任意规则（人工管理面使用）。
 *
 * 参数：config、id、actor
 * 返回：被删除的 `RuleRecord`
 * 异常：`RULE_NOT_FOUND` / `RULES_BUSY` / `RULES_WRITE_FAILED`
 * 约束：**Agent 面禁止直接调用**，必须走 `deleteAiRule()`
 * 设计文档：§ S-01 §5.1
 */
export function deleteRule(
  config: KiConfig,
  id: string,
  actor: string,
): RuleRecord {
  return withRulesLock(config, () => {
    const file = readRules(config);
    const idx = file.rules.findIndex((r) => r.id === id);
    if (idx < 0) throw new RulesError('RULE_NOT_FOUND', `规则不存在：${id}`);
    const target = file.rules[idx]!;
    // 内置规则不可删除：只能禁用（enabled=false）或编辑/恢复默认
    if (target.builtin === true) {
      throw new RulesError('RULE_BUILTIN_LOCKED', '内置规则不可删除，只能禁用或修改内容');
    }
    const [removed] = file.rules.splice(idx, 1);
    writeRules(config, file);
    rulesLog('delete', {
      who: actor,
      scope: removed!.scope,
      ruleId: removed!.id,
      chars: removed!.text.length,
    });
    return removed!;
  });
}

/**
 * Agent 专用删除：只删 AI 规则。
 *
 * 参数：config、target（`id` 或 `text` 二选一，必须带 `scope`）、actor
 * 返回：被删除的 `RuleRecord`
 * 异常：
 *   `RULE_TARGET_INVALID` — id 与 text 都没传
 *   `RULE_NOT_FOUND` — 无匹配
 *   `RULE_NOT_AI` — 命中人工规则
 *   `RULE_AMBIGUOUS` — 命中多条 AI 规则（正常不应发生）
 *   `RULES_BUSY` / `RULES_WRITE_FAILED`
 * 预期行为：持锁 → 按 id 或 `scope + text.trim()` 定位 → 校验 source → 删除 → 写盘
 * 设计文档：§ S-01 §5.1 / §6
 */
export function deleteAiRule(
  config: KiConfig,
  target: { id?: string; scope: string; text?: string },
  actor: string,
): RuleRecord {
  if (!target.id && !target.text) {
    throw new RulesError('RULE_TARGET_INVALID', '删除规则必须提供 id 或 text 之一');
  }
  return withRulesLock(config, () => {
    const file = readRules(config);
    let rule: RuleRecord | undefined;

    if (target.id) {
      rule = file.rules.find((r) => r.id === target.id && r.scope === target.scope);
    } else {
      const wanted = target.text!.trim();
      const matches = file.rules.filter((r) => r.scope === target.scope && r.text.trim() === wanted);
      if (matches.length > 1) {
        throw new RulesError(
          'RULE_AMBIGUOUS',
          `匹配到多条规则，请改用 id 删除：${matches.map((r) => r.id).join('、')}`,
        );
      }
      rule = matches[0];
    }

    if (!rule) throw new RulesError('RULE_NOT_FOUND', `在「${target.scope}」中未找到匹配的规则`);
    if (rule.source !== 'ai') {
      throw new RulesError('RULE_NOT_AI', '这是人工规则：Agent 只能删除 AI 规则，人工规则请在设置页删除');
    }

    const idx = file.rules.indexOf(rule);
    file.rules.splice(idx, 1);
    writeRules(config, file);
    rulesLog('delete', {
      who: actor,
      scope: rule.scope,
      ruleId: rule.id,
      chars: rule.text.length,
    });
    return rule;
  });
}

/**
 * 物理清理：删除超容的 AI 规则（只删 AI，不删人工）。
 *
 * 参数：config、scopes、now 可选
 * 返回：`{ removed }`
 * 异常：内部捕获并记日志，不向调用方抛
 * 预期行为：持锁 → 逐 scope 淘汰“age > 1 天且超出 20 条”的最早项 → 有变化才写盘
 * 约束：由 `maybeGcRules()` 异步触发；读路径不得 await 它
 * 设计文档：§ S-01 §3.3 / §5.3
 */
export function gcRules(
  config: KiConfig,
  scopes: string[],
  now?: Date,
): { removed: number } {
  const nowMs = (now ?? new Date()).getTime();
  let removed = 0;

  try {
    withRulesLock(config, () => {
      const file = readRules(config);
      let changed = false;
      let count = 0;

      for (const scope of new Set(scopes)) {
        const ai = aiRulesOf(file, scope);
        while (ai.length > AI_SOFT_CAP) {
          const candidate = ai.filter((r) => ageMs(r, nowMs) > DAY_MS).sort(oldestFirst)[0];
          if (!candidate) break;
          const idx = file.rules.indexOf(candidate);
          if (idx < 0) break;
          file.rules.splice(idx, 1);
          const aiIdx = ai.indexOf(candidate);
          if (aiIdx >= 0) ai.splice(aiIdx, 1);
          count += 1;
          changed = true;
        }
      }

      if (changed) {
        writeRules(config, file);
        removed = count;
      }
    });
  } catch (err) {
    rulesLog('error', {
      code: err instanceof RulesError ? err.code : 'RULES_WRITE_FAILED',
      scope: scopes.join(','),
    });
    return { removed: 0 };
  }

  if (removed > 0) {
    rulesLog('gc', { scope: scopes.join(','), evicted: removed });
  }
  return { removed };
}

/**
 * 读调用后的异步 GC 触发器（fire-and-forget）。
 *
 * 参数：config、scopes、now 可选
 * 返回：void
 * 异常：不抛
 * 预期行为：
 *   1. 逐 scope 比对 `lastGcAt`；距上次 < 5 分钟则跳过
 *   2. 命中则更新 `lastGcAt`，`setImmediate` 里跑一次 `gcRules`
 * 约束：
 *   · **只读 Token 的调用方不得调用**（由 S-02 工具层判定）；
 *   · 不阻塞、不 await、不因 GC 失败影响本次检索
 * 设计文档：§ S-01 §3.3 / §7
 */
export function maybeGcRules(
  config: KiConfig,
  scopes: string[],
  now?: Date,
): void {
  const at = (now ?? new Date()).getTime();
  for (const scope of new Set(scopes)) {
    const last = lastGcAt.get(scope) ?? 0;
    if (at - last < GC_THROTTLE_MS) continue;
    lastGcAt.set(scope, at);
    setImmediate(() => {
      try {
        gcRules(config, [scope], now);
      } catch (err) {
        // gcRules 内部已吞错；这里只兜住同步阶段之外的意外
        rulesLog('error', {
          code: err instanceof RulesError ? err.code : 'RULES_WRITE_FAILED',
          scope,
        });
      }
    });
  }
}
