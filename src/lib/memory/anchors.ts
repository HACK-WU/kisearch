/**
 * 记忆锚点注册表、库默认策略、期限快照与变更预演 / 提交 / 撤销（事件 #28 · T02）
 *
 * 落点（scope 的 `.memory/`，与记忆元数据同目录，随备份 / 删库清理）：
 *   anchors.json        锚点注册表 + 库默认策略（version 1）
 *   anchor-changes.json 变更与审计记录（滚动上限）
 *
 * 约束（见《锚点管理与会话记忆详细设计》§2 / §4 与《锚点管理现状核对与接口冻结》§4）：
 * - 普通锚点名称 / 别名按 NFKC、去首尾空白、折叠空白、大小写归一后库内共同判重；
 * - 事件锚点由事件目录派生（id = event:<eventId>），禁止手工注册 / 重命名 / 合并；
 * - 预演不写业务数据（preview 仅存进程内，5 分钟有效）；
 * - 提交前复核预演绑定的版本与对象集合，冲突零写入；requestId 幂等；
 * - 变更先写 pending 记录，再落盘，最后标 committed；下次写操作先恢复 pending。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { getMemoryStoreDir, readMemories, writeMemories } from './store.js';
import { MEMORY_LIMITS } from './constants.js';
import { readAllEvents, isEventClosed, isEventTerminated, isEventArchived } from '../events/store.js';
import { GovernanceError } from '../governance-errors.js';
import { readJson, writeJson } from '../store.js';
import { withScopeWriteLockRetry } from '../scope-write-lock.js';
import { validateScope } from '../scope.js';
import { snapshot, transaction, type AutoMemory } from '../session-memory/store.js';

export const DAY = 86_400_000;
export const ANCHOR_PREVIEW_TTL_MS = 5 * 60_000;
export const ANCHOR_CHANGES_CAP = 500;
export const EVENT_ANCHOR_PREFIX = 'event:';
export const LEGACY_ANCHOR_PREFIX = 'legacy:';
export const ANCHOR_OP = 'memory-anchor';

const POLICY_DAYS = new Set([7, 30, 90]);
const RESERVED_ANCHOR_NAMES = new Set(['待归类', '普通锚点', '事件锚点', '全部锚点']);

export type AnchorKind = 'normal' | 'event';
export type AnchorStatus = 'active' | 'disabled' | 'merged';
export type AiMode = 'direct' | 'approve' | 'forbid';
export type PolicyKind = 'inherit' | 'days' | 'permanent' | 'follow_event';

export interface AnchorPolicy {
  kind: PolicyKind;
  days?: number;
}

export interface PermanentGrant {
  grantedBy: string;
  grantedAt: number;
  policyRevision: number;
}

export interface AnchorRecord {
  id: string;
  kind: AnchorKind;
  name: string;
  aliases: string[];
  description: string;
  eventId?: string;
  status: AnchorStatus;
  policy: AnchorPolicy;
  aiMode: AiMode;
  permanentGrant: PermanentGrant | null;
  /** 已合并到目标锚点（旧 ID 重定向；禁止再编辑 / 合并） */
  mergedInto?: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface AnchorDefaults {
  normal: { kind: 'days'; days: number } | { kind: 'permanent' };
  event: { kind: 'follow_event' } | { kind: 'days'; days: number } | { kind: 'permanent' };
  revision: number;
}

export interface AnchorStoreFile {
  version: 1;
  scope: string;
  defaults: AnchorDefaults;
  anchors: AnchorRecord[];
}

export interface PolicySnapshot {
  kind: 'days' | 'permanent' | 'follow_event';
  days: number | null;
  resolvedDays: number | null;
  source: 'anchor' | 'scope_default' | 'event';
  policyRevision: number | null;
  anchorRevision: number | null;
  defaultsRevision: number;
  capturedAt: number;
}

export interface ResolvedPolicy {
  kind: 'days' | 'permanent' | 'follow_event';
  days: number | null;
  resolvedDays: number | null;
  source: 'anchor' | 'scope_default' | 'event';
  policyRevision: number | null;
  anchorRevision: number | null;
}

export interface AnchorCounts {
  active: number;
  review: number;
  expired: number;
  disabled: number;
}

export interface AnchorView {
  id: string;
  kind: AnchorKind;
  name: string;
  aliases: string[];
  description: string;
  status: AnchorStatus;
  eventId: string | null;
  eventShortId: number | null;
  eventState: 'open' | 'archived' | null;
  policy: { kind: PolicyKind; days: number | null; resolvedDays: number | null; source: ResolvedPolicy['source'] };
  aiMode: AiMode;
  permanentGrant: PermanentGrant | null;
  counts: AnchorCounts;
  lastUsedAt: number | null;
  revision: number;
  allowedActions: string[];
}

export interface PreviewItem {
  memoryId: string;
  anchorId: string;
  state: string;
  currentExpiresAt: number | null;
  nextExpiresAt: number | null;
  effect: 'expire_now' | 'remain_active' | 'skipped' | 'moved' | 'classified';
  reason: string | null;
  version: number;
}

export interface AnchorFieldDelta {
  policy?: AnchorPolicy;
  permanentGrant?: PermanentGrant | null;
  status?: AnchorStatus;
  aliases?: string[];
  mergedInto?: string | null;
}

export interface AnchorFieldChange {
  anchorId: string;
  beforeRevision: number;
  afterRevision: number;
  before: AnchorFieldDelta;
  after: AnchorFieldDelta;
}

export interface MemoryFieldChange {
  memoryId: string;
  anchorId: string;
  before: { expiresAt: number | null; policySnapshot: PolicySnapshot | null; version: number; anchorId?: string | null; anchor?: string };
  after: { expiresAt: number | null; policySnapshot: PolicySnapshot | null; version: number; anchorId?: string | null; anchor?: string };
}

export interface ManualMemoryChange {
  id: string;
  before: { anchor: string };
  after: { anchor: string };
}

export interface AliasConflict {
  name: string;
  anchorId: string;
  anchorName: string;
}

export interface AnchorChangeRecord {
  changeId: string;
  at: number;
  actor: string;
  operation: string;
  targetIds: string[];
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  affectedCount: number;
  undoable: boolean;
  undoReason: string | null;
  requestId: string;
  status: 'pending' | 'committed';
  payloadHash: string;
  undoOf?: string;
  undoneBy?: string;
  sourcePreviewId?: string;
  anchorChanges: AnchorFieldChange[];
  memoryChanges: MemoryFieldChange[];
  manualChanges?: ManualMemoryChange[];
  conflicts?: AliasConflict[];
  skipped?: Record<string, number>;
  resultCounts?: { expireNow: number; remainActive: number };
}

interface ChangesFile {
  version: 1;
  scope: string;
  items: AnchorChangeRecord[];
}

interface PreviewPlan {
  anchorChanges: AnchorFieldChange[];
  memoryChanges: MemoryFieldChange[];
  manualChanges?: ManualMemoryChange[];
  conflicts?: AliasConflict[];
  items: PreviewItem[];
  total: number;
  expireNow: number;
  remainActive: number;
  skipped: Record<string, number>;
}

interface StoredPreview {
  previewId: string;
  scope: string;
  actor: string;
  createdAt: number;
  expiresAt: number;
  operation: string;
  targetIds: string[];
  payloadHash: string;
  plan: PreviewPlan;
}

const previews = new Map<string, StoredPreview>();

/* ════════════════ 归一化与校验 ════════════════ */

/** 锚点名称 / 别名判重口径：NFKC、去首尾空白、折叠连续空白、大小写归一 */
export function normalizeAnchorName(raw: unknown): string {
  return String(raw ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function displayName(raw: string): string {
  // 保留原文展示：只去首尾空白，不做 NFKC / 空白折叠（判重走 normalizeAnchorName）
  return raw.trim();
}

export function validateAnchorName(raw: unknown, label = '锚点名称'): string {
  if (typeof raw !== 'string') throw new GovernanceError('ANCHOR_INVALID', `${label}必须是字符串`);
  const display = displayName(raw);
  if (!display) throw new GovernanceError('ANCHOR_INVALID', `${label}不能为空`);
  if (display.length > MEMORY_LIMITS.anchor) {
    throw new GovernanceError('ANCHOR_INVALID', `${label}不能超过 ${MEMORY_LIMITS.anchor} 字（当前 ${display.length} 字）`);
  }
  if (display.includes('】') || /[\r\n]/.test(display)) {
    throw new GovernanceError('ANCHOR_INVALID', `${label}不能包含「】」或换行符`);
  }
  const norm = normalizeAnchorName(display);
  if (RESERVED_ANCHOR_NAMES.has(norm)) {
    throw new GovernanceError('ANCHOR_INVALID', `「${display}」是保留名称，不能作为${label}`);
  }
  if (/^#?\d+$/.test(norm) || /^evt_/i.test(norm)) {
    throw new GovernanceError('ANCHOR_INVALID', `${label}不能是事件编号（事件请使用事件锚点）`);
  }
  return display;
}

export function validateAnchorAliases(raw: unknown, name: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new GovernanceError('ANCHOR_INVALID', '锚点别名必须是字符串数组');
  const seen = new Set<string>([normalizeAnchorName(name)]);
  const out: string[] = [];
  for (const item of raw) {
    const display = validateAnchorName(item, '锚点别名');
    const norm = normalizeAnchorName(display);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(display);
    if (out.length > 20) throw new GovernanceError('ANCHOR_INVALID', '锚点别名最多 20 个');
  }
  return out;
}

function validateDescription(raw: unknown): string {
  if (raw === undefined) return '';
  if (typeof raw !== 'string') throw new GovernanceError('ANCHOR_INVALID', '锚点描述必须是字符串');
  const s = raw.trim();
  if (s.length > 500) throw new GovernanceError('ANCHOR_INVALID', '锚点描述不能超过 500 字');
  return s;
}

export function validateAnchorPolicy(kind: AnchorKind, raw: unknown): AnchorPolicy {
  if (kind === 'event') {
    if (raw === undefined) return { kind: 'inherit' };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new GovernanceError('INVALID_POLICY', '锚点策略必须是对象');
    }
    const r = raw as { kind?: unknown; days?: unknown };
    if (r.kind === 'inherit' || r.kind === 'follow_event') return { kind: r.kind };
    if (r.kind === 'permanent') return { kind: 'permanent' };
    if (r.kind === 'days' && typeof r.days === 'number' && POLICY_DAYS.has(r.days)) {
      return { kind: 'days', days: r.days };
    }
    throw new GovernanceError('INVALID_POLICY', '事件锚点策略只能是 follow_event / inherit / days（7|30|90）/ permanent');
  }
  if (raw === undefined) return { kind: 'inherit' };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GovernanceError('INVALID_POLICY', '锚点策略必须是对象');
  }
  const r = raw as { kind?: unknown; days?: unknown };
  if (r.kind === 'inherit') return { kind: 'inherit' };
  if (r.kind === 'permanent') return { kind: 'permanent' };
  if (r.kind === 'days') {
    if (typeof r.days !== 'number' || !POLICY_DAYS.has(r.days)) {
      throw new GovernanceError('INVALID_POLICY', '普通锚点天数只能是 7 / 30 / 90 天');
    }
    return { kind: 'days', days: r.days };
  }
  throw new GovernanceError('INVALID_POLICY', '普通锚点策略只能是 inherit / days（7|30|90）/ permanent');
}

function validateDefaultsNormal(raw: unknown): AnchorDefaults['normal'] {
  if (raw === undefined) return { kind: 'days', days: 7 };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GovernanceError('INVALID_POLICY', '库默认策略必须是对象');
  }
  const r = raw as { kind?: unknown; days?: unknown };
  if (r.kind === 'permanent') return { kind: 'permanent' };
  if (r.kind === 'days') {
    if (typeof r.days !== 'number' || !POLICY_DAYS.has(r.days)) {
      throw new GovernanceError('INVALID_POLICY', '库默认天数只能是 7 / 30 / 90 天');
    }
    return { kind: 'days', days: r.days };
  }
  throw new GovernanceError('INVALID_POLICY', '库默认策略只能是 days（7|30|90）或 permanent（不可再继承）');
}

function validateDefaultsEvent(raw: unknown): AnchorDefaults['event'] {
  if (raw === undefined) return { kind: 'follow_event' };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GovernanceError('INVALID_POLICY', '事件锚点默认策略必须是对象');
  }
  const r = raw as { kind?: unknown; days?: unknown };
  if (r.kind === 'follow_event') return { kind: 'follow_event' };
  if (r.kind === 'permanent') return { kind: 'permanent' };
  if (r.kind === 'days' && typeof r.days === 'number' && POLICY_DAYS.has(r.days)) {
    return { kind: 'days', days: r.days };
  }
  throw new GovernanceError('INVALID_POLICY', '事件锚点默认只能是 follow_event / days（7|30|90）/ permanent');
}

function validateAiMode(raw: unknown): AiMode {
  if (raw === 'direct' || raw === 'approve' || raw === 'forbid') return raw;
  throw new GovernanceError('ANCHOR_INVALID', 'AI 写入模式只能是 direct / approve / forbid');
}

/* ════════════════ 存储 ════════════════ */

function anchorsPath(scope: string): string {
  validateScope(scope);
  return path.join(getMemoryStoreDir(scope), 'anchors.json');
}

function changesPath(scope: string): string {
  validateScope(scope);
  return path.join(getMemoryStoreDir(scope), 'anchor-changes.json');
}

function emptyDefaults(): AnchorDefaults {
  return { normal: { kind: 'days', days: 7 }, event: { kind: 'follow_event' }, revision: 0 };
}

function emptyStore(scope: string): AnchorStoreFile {
  return { version: 1, scope, defaults: emptyDefaults(), anchors: [] };
}

export function readAnchorStore(scope: string): AnchorStoreFile {
  const file = anchorsPath(scope);
  if (!fs.existsSync(file)) return emptyStore(scope);
  let data: AnchorStoreFile;
  try {
    data = readJson<AnchorStoreFile>(file) as AnchorStoreFile;
  } catch (err) {
    throw new GovernanceError('ANCHOR_INVALID', `锚点存储文件损坏（${path.basename(file)}）：${(err as Error).message}`);
  }
  if (
    !data || data.version !== 1 || !Array.isArray(data.anchors) || !data.defaults
    || !data.defaults.normal || !data.defaults.event || !Number.isInteger(data.defaults.revision)
  ) {
    throw new GovernanceError('ANCHOR_INVALID', '锚点存储文件结构无效');
  }
  return data;
}

function writeAnchorStore(scope: string, store: AnchorStoreFile): void {
  writeJson(anchorsPath(scope), store as unknown as Record<string, unknown>);
}

function readChanges(scope: string): ChangesFile {
  const file = changesPath(scope);
  if (!fs.existsSync(file)) return { version: 1, scope, items: [] };
  try {
    const data = readJson<ChangesFile>(file);
    if (!data || data.version !== 1 || !Array.isArray(data.items)) throw new Error('结构无效');
    return data;
  } catch (err) {
    throw new GovernanceError('ANCHOR_INVALID', `锚点变更记录损坏（${path.basename(file)}）：${(err as Error).message}`);
  }
}

function writeChanges(scope: string, doc: ChangesFile): void {
  doc.items = doc.items.slice(-ANCHOR_CHANGES_CAP);
  writeJson(changesPath(scope), doc as unknown as Record<string, unknown>);
}

/* ════════════════ 策略与期限 ════════════════ */

export function anchorNormNames(a: Pick<AnchorRecord, 'name' | 'aliases'>): Set<string> {
  const set = new Set<string>();
  for (const n of [a.name, ...(a.aliases ?? [])]) {
    const norm = normalizeAnchorName(n);
    if (norm) set.add(norm);
  }
  return set;
}

function findNormalAnchorByName(store: AnchorStoreFile, name: string): AnchorRecord | undefined {
  const norm = normalizeAnchorName(name);
  if (!norm) return undefined;
  return store.anchors.find((a) => a.kind === 'normal' && a.status !== 'merged' && anchorNormNames(a).has(norm));
}

export function eventAnchorId(eventId: string): string {
  return EVENT_ANCHOR_PREFIX + eventId;
}

export function legacyAnchorId(name: string): string {
  return LEGACY_ANCHOR_PREFIX + encodeURIComponent(normalizeAnchorName(name));
}

/** 合并后的旧锚点 id 重定向到目标（链式跟随，带环保护） */
export function redirectAnchorId(store: AnchorStoreFile, id: string): string {
  let cur = id;
  for (let i = 0; i < 8; i += 1) {
    const a = store.anchors.find((x) => x.id === cur);
    if (!a?.mergedInto) return cur;
    cur = a.mergedInto;
  }
  return cur;
}

/** 记忆归属的锚点 id：事件记忆用事件锚点；普通锚点按 anchorId 或名称 / 别名解析；否则 legacy */
export function resolveAnchorId(
  store: AnchorStoreFile,
  m: { anchorId?: string; anchor?: string; event?: string },
): string {
  if (m.event) return eventAnchorId(m.event);
  if (m.anchorId) {
    if (m.anchorId.startsWith(EVENT_ANCHOR_PREFIX)) return m.anchorId;
    if (store.anchors.some((a) => a.id === m.anchorId)) return redirectAnchorId(store, m.anchorId);
  }
  const hit = findNormalAnchorByName(store, m.anchor ?? '');
  if (hit) return redirectAnchorId(store, hit.id);
  return legacyAnchorId(m.anchor ?? '');
}

function resolveEventDefaultPolicy(defaults: AnchorDefaults, anchorRevision: number | null): ResolvedPolicy {
  const evDef = defaults.event ?? { kind: 'follow_event' as const };
  if (evDef.kind === 'days') {
    return { kind: 'days', days: evDef.days, resolvedDays: evDef.days, source: 'scope_default', policyRevision: defaults.revision, anchorRevision };
  }
  if (evDef.kind === 'permanent') {
    return { kind: 'permanent', days: null, resolvedDays: null, source: 'scope_default', policyRevision: defaults.revision, anchorRevision };
  }
  return { kind: 'follow_event', days: null, resolvedDays: null, source: 'event', policyRevision: defaults.revision, anchorRevision };
}

export function resolveAnchorPolicy(anchor: AnchorRecord | undefined, defaults: AnchorDefaults): ResolvedPolicy {
  if (anchor?.kind === 'event') {
    if (anchor.policy.kind === 'days') {
      return { kind: 'days', days: anchor.policy.days ?? 7, resolvedDays: anchor.policy.days ?? 7, source: 'anchor', policyRevision: anchor.revision, anchorRevision: anchor.revision };
    }
    if (anchor.policy.kind === 'permanent') {
      return { kind: 'permanent', days: null, resolvedDays: null, source: 'anchor', policyRevision: anchor.revision, anchorRevision: anchor.revision };
    }
    return resolveEventDefaultPolicy(defaults, anchor.revision);
  }
  if (!anchor) {
    return defaults.normal.kind === 'days'
      ? { kind: 'days', days: defaults.normal.days, resolvedDays: defaults.normal.days, source: 'scope_default', policyRevision: defaults.revision, anchorRevision: null }
      : { kind: 'permanent', days: null, resolvedDays: null, source: 'scope_default', policyRevision: defaults.revision, anchorRevision: null };
  }
  if (anchor.policy.kind === 'inherit') {
    return defaults.normal.kind === 'days'
      ? { kind: 'days', days: defaults.normal.days, resolvedDays: defaults.normal.days, source: 'scope_default', policyRevision: defaults.revision, anchorRevision: anchor.revision }
      : { kind: 'permanent', days: null, resolvedDays: null, source: 'scope_default', policyRevision: defaults.revision, anchorRevision: anchor.revision };
  }
  if (anchor.policy.kind === 'days') {
    return { kind: 'days', days: anchor.policy.days ?? 7, resolvedDays: anchor.policy.days ?? 7, source: 'anchor', policyRevision: anchor.revision, anchorRevision: anchor.revision };
  }
  return { kind: 'permanent', days: null, resolvedDays: null, source: 'anchor', policyRevision: anchor.revision, anchorRevision: anchor.revision };
}

export function resolvePolicyForMemory(
  store: AnchorStoreFile,
  m: { anchorId?: string; anchor?: string; event?: string },
): { anchorId: string; policy: ResolvedPolicy } {
  const anchorId = resolveAnchorId(store, m);
  if (anchorId.startsWith(EVENT_ANCHOR_PREFIX)) {
    const rec = store.anchors.find((a) => a.id === anchorId && a.kind === 'event');
    if (rec) return { anchorId, policy: resolveAnchorPolicy(rec, store.defaults) };
    return { anchorId, policy: resolveEventDefaultPolicy(store.defaults, null) };
  }
  const anchor = store.anchors.find((a) => a.id === anchorId && a.kind === 'normal');
  return { anchorId, policy: resolveAnchorPolicy(anchor, store.defaults) };
}

export function policySnapshotOf(policy: ResolvedPolicy, now: number, defaultsRevision = 0): PolicySnapshot {
  return {
    kind: policy.kind,
    days: policy.days,
    resolvedDays: policy.resolvedDays,
    source: policy.source,
    policyRevision: policy.policyRevision,
    anchorRevision: policy.anchorRevision,
    defaultsRevision,
    capturedAt: now,
  };
}

export function normalizeFactText(v: string): string {
  return v.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function factKeyOf(anchorKey: string, condition: string, body: string): string {
  return createHash('sha256').update(JSON.stringify([anchorKey, normalizeFactText(condition), normalizeFactText(body)])).digest('hex');
}

export function computeExpiresAt(
  firstEffectiveAt: number,
  policy: Pick<ResolvedPolicy, 'kind' | 'days'>,
  hardDeadline?: number | null,
): number | null {
  let expiresAt: number | null = null;
  if (policy.kind === 'days' && typeof policy.days === 'number') expiresAt = firstEffectiveAt + policy.days * DAY;
  if (hardDeadline !== undefined && hardDeadline !== null) {
    expiresAt = expiresAt === null ? hardDeadline : Math.min(expiresAt, hardDeadline);
  }
  return expiresAt;
}

/* ════════════════ 列表与视图 ════════════════ */

function emptyCounts(): AnchorCounts {
  return { active: 0, review: 0, expired: 0, disabled: 0 };
}

function loadAutoMemoriesSafe(scope: string): AutoMemory[] {
  try {
    return snapshot(scope).memories;
  } catch {
    return [];
  }
}

function countMemories(scope: string, store: AnchorStoreFile, now: number, preloaded?: AutoMemory[]): Map<string, { counts: AnchorCounts; lastUsedAt: number | null }> {
  const map = new Map<string, { counts: AnchorCounts; lastUsedAt: number | null }>();
  const bump = (anchorId: string, bucket: keyof AnchorCounts, at: number) => {
    let row = map.get(anchorId);
    if (!row) {
      row = { counts: emptyCounts(), lastUsedAt: null };
      map.set(anchorId, row);
    }
    row.counts[bucket] += 1;
    if (row.lastUsedAt === null || at > row.lastUsedAt) row.lastUsedAt = at;
  };
  const mems = preloaded ?? loadAutoMemoriesSafe(scope);
  for (const m of mems) {
    const anchorId = resolveAnchorId(store, m);
    const at = m.updatedAt ?? m.created;
    if (m.state === 'active') {
      const expired = m.expiresAt !== null && m.expiresAt <= now;
      bump(anchorId, expired ? 'expired' : 'active', at);
    } else if (m.state === 'review') bump(anchorId, 'review', at);
    else if (m.state === 'disabled') bump(anchorId, 'disabled', at);
    else if (m.state === 'archived' || m.state === 'superseded') bump(anchorId, 'expired', at);
  }
  for (const r of readMemories(scope)) {
    const anchorId = resolveAnchorId(store, { anchor: r.anchor });
    bump(anchorId, 'active', r.updatedAt);
  }
  return map;
}

function normalAnchorView(
  a: AnchorRecord,
  store: AnchorStoreFile,
  counts: Map<string, { counts: AnchorCounts; lastUsedAt: number | null }>,
): AnchorView {
  const resolved = resolveAnchorPolicy(a, store.defaults);
  const row = counts.get(a.id);
  return {
    id: a.id,
    kind: 'normal',
    name: a.name,
    aliases: a.aliases,
    description: a.description,
    status: a.status,
    eventId: null,
    eventShortId: null,
    eventState: null,
    policy: { kind: a.policy.kind, days: a.policy.days ?? null, resolvedDays: resolved.resolvedDays, source: resolved.source },
    aiMode: a.aiMode,
    permanentGrant: a.permanentGrant ?? null,
    counts: row?.counts ?? emptyCounts(),
    lastUsedAt: row?.lastUsedAt ?? null,
    revision: a.revision,
    allowedActions: a.status === 'active' ? ['edit', 'disable', 'merge'] : a.status === 'merged' ? ['view'] : ['edit', 'enable'],
  };
}

function eventRecordView(
  e: { id: string; title: string; shortId: number },
  closed: boolean,
  archived: boolean,
  rec: AnchorRecord | undefined,
  store: AnchorStoreFile,
  row?: { counts: AnchorCounts; lastUsedAt: number | null },
): AnchorView {
  const policyKind: PolicyKind = rec ? rec.policy.kind : 'inherit';
  const policyDays = rec && rec.policy.kind === 'days' ? (rec.policy.days ?? 7) : null;
  const resolved = rec ? resolveAnchorPolicy(rec, store.defaults) : resolveEventDefaultPolicy(store.defaults, null);
  return {
    id: eventAnchorId(e.id),
    kind: 'event',
    name: e.title,
    aliases: [],
    description: '',
    status: closed ? 'disabled' : 'active',
    eventId: e.id,
    eventShortId: e.shortId,
    eventState: archived ? 'archived' : 'open',
    policy: { kind: policyKind, days: policyDays, resolvedDays: resolved.resolvedDays, source: resolved.source },
    aiMode: rec?.aiMode ?? 'direct',
    permanentGrant: rec?.permanentGrant ?? null,
    counts: row?.counts ?? emptyCounts(),
    lastUsedAt: row?.lastUsedAt ?? null,
    revision: rec?.revision ?? 1,
    allowedActions: closed ? ['view'] : ['edit'],
  };
}

function baseEventAnchorRecord(e: { id: string; title: string }, closed: boolean, now: number): AnchorRecord {
  return {
    id: eventAnchorId(e.id),
    kind: 'event',
    name: e.title,
    aliases: [],
    description: '',
    eventId: e.id,
    status: closed ? 'disabled' : 'active',
    policy: { kind: 'inherit' },
    aiMode: 'direct',
    permanentGrant: null,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
}

function findEventForAnchor(scope: string, anchorId: string) {
  if (!anchorId.startsWith(EVENT_ANCHOR_PREFIX)) return undefined;
  const eventId = anchorId.slice(EVENT_ANCHOR_PREFIX.length);
  return readAllEvents(scope).find((e) => e.id === eventId && e.scope === scope);
}

/** 事件锚点默认不落库；首次覆盖策略 / AI 模式时按当前事件状态懒创建覆盖记录 */
function ensureEventAnchorRecord(scope: string, store: AnchorStoreFile, anchorId: string, now: number): AnchorRecord | undefined {
  const existing = store.anchors.find((a) => a.id === anchorId && a.kind === 'event');
  if (existing) return existing;
  const ev = findEventForAnchor(scope, anchorId);
  if (!ev) return undefined;
  const rec = baseEventAnchorRecord(ev, isEventClosed(ev) || isEventTerminated(ev), now);
  store.anchors.push(rec);
  return rec;
}

function eventAnchorViews(scope: string, store: AnchorStoreFile, counts: Map<string, { counts: AnchorCounts; lastUsedAt: number | null }>): AnchorView[] {
  const out: AnchorView[] = [];
  for (const e of readAllEvents(scope)) {
    if (e.scope !== scope) continue;
    const closed = isEventClosed(e) || isEventTerminated(e);
    const archived = closed || isEventArchived(e);
    const id = eventAnchorId(e.id);
    const rec = store.anchors.find((a) => a.id === id && a.kind === 'event');
    out.push(eventRecordView(e, closed, archived, rec, store, counts.get(id)));
  }
  return out;
}

function matchesPolicyFilter(view: AnchorView, filter: string): boolean {
  const p = view.policy;
  if (filter === 'follow_event') return p.kind === 'follow_event' || (p.kind === 'inherit' && p.source === 'event');
  if (filter === 'inherit' || filter === 'days' || filter === 'permanent') {
    return p.kind === filter;
  }
  if (filter.startsWith('days:')) return p.kind === 'days' && String(p.resolvedDays) === filter.slice('days:'.length);
  return false;
}

export interface ListAnchorsOptions {
  kind?: string;
  q?: string;
  status?: string;
  effectivePolicy?: string;
  cursor?: string;
  limit?: number;
}

export function listAnchors(scope: string, opts: ListAnchorsOptions = {}): {
  ok: true;
  scope: string;
  items: AnchorView[];
  counts: { normal: number; event: number; unclassified: number };
  nextCursor: string | null;
} {
  const store = readAnchorStore(scope);
  const now = Date.now();
  const stateMemories = loadAutoMemoriesSafe(scope);
  const counts = countMemories(scope, store, now, stateMemories);
  const showMerged = opts.status === 'merged';
  const evViews = eventAnchorViews(scope, store, counts);
  const activeNormals = store.anchors
    .filter((a) => a.kind === 'normal' && a.status !== 'merged')
    .map((a) => normalAnchorView(a, store, counts));
  const baseItems: AnchorView[] = showMerged
    ? [...store.anchors.filter((a) => a.kind === 'normal' && a.status === 'merged').map((a) => normalAnchorView(a, store, counts)), ...evViews]
    : [...activeNormals, ...evViews];
  // Q44：tab 徽标计数来自未过滤列表，不随筛选变化
  const countsSummary = {
    normal: activeNormals.length,
    event: evViews.length,
    unclassified: stateMemories.filter((m) => isUnclassifiedInWindow(m, now)).length,
  };
  let items: AnchorView[] = baseItems;
  if (opts.kind === 'normal' || opts.kind === 'event') items = items.filter((v) => v.kind === opts.kind);
  if (opts.status === 'active' || opts.status === 'disabled' || opts.status === 'merged') items = items.filter((v) => v.status === opts.status);
  if (opts.effectivePolicy) items = items.filter((v) => matchesPolicyFilter(v, String(opts.effectivePolicy)));
  if (opts.q) {
    const q = normalizeAnchorName(opts.q);
    items = items.filter((v) => {
      const hay = [v.name, ...v.aliases, v.description, v.eventShortId !== null ? '#' + v.eventShortId : '', v.eventShortId !== null ? String(v.eventShortId) : '']
        .map(normalizeAnchorName).join(' ');
      return hay.includes(q);
    });
  }
  const total = items.length;
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
  let offset = 0;
  if (opts.cursor) {
    try {
      const parsed = JSON.parse(Buffer.from(opts.cursor, 'base64url').toString('utf8')) as { o?: unknown };
      if (typeof parsed.o === 'number' && Number.isInteger(parsed.o) && parsed.o >= 0) offset = parsed.o;
    } catch { /* 非法游标按第一页 */ }
  }
  const page = items.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const nextCursor = nextOffset < total ? Buffer.from(JSON.stringify({ o: nextOffset })).toString('base64url') : null;
  return { ok: true, scope, items: page, counts: countsSummary, nextCursor };
}

/* ════════════════ 管理列举（T04：按锚点 / 状态 / 待归类，无需搜索词） ════════════════ */

const API_MEMORY_STATES = new Set(['active', 'review', 'unclassified', 'disabled', 'expired', 'permanent', 'archived']);

export interface MemoryListItem {
  id: string;
  source: 'manual' | 'auto';
  title: string;
  anchorId: string | null;
  anchorName: string;
  eventId: string | null;
  state: string;
  expiresAt: number | null;
  expiresSource: string | null;
  version: number;
  createdAt: number;
  updatedAt: number;
  missingVerification?: string;
  allowedActions: string[];
}

export interface ListMemoriesOptions {
  anchorId?: string;
  state?: string;
  bucket?: string;
  cursor?: string;
  limit?: number;
}

function autoApiState(m: AutoMemory, now: number): string {
  if (m.state === 'active') return m.expiresAt !== null && m.expiresAt <= now ? 'expired' : 'active';
  if (m.state === 'superseded') return 'expired';
  if (m.state === 'adopted') return 'permanent';
  return m.state;
}

function isUnclassifiedInWindow(m: AutoMemory, now: number): boolean {
  return m.state === 'unclassified' && (m.expiresAt === null || m.expiresAt > now);
}

function allowedActionsForMemory(m: AutoMemory, apiState: string): string[] {
  if (apiState === 'review') return ['confirm', 'reject', 'edit'];
  // Q57：事件重开后来源为 review 的归档记忆仍可人工确认 / 驳回
  if (apiState === 'archived' && m.archivedFrom === 'review') return ['confirm', 'reject', 'edit'];
  if (apiState === 'unclassified') return ['classify', 'delete'];
  // Q45：无固定到期的记录不可 extend
  if (apiState === 'active') return m.expiresAt === null ? ['edit', 'disable'] : ['edit', 'disable', 'extend'];
  return ['delete'];
}

/**
 * 统一管理列举（手动 + 自动）：传 `anchorId` 与 `state` 即可分页，无需搜索词。
 * 待归类用 `bucket=unclassified`（不伪造 anchorId）；未授权记录不参与数量统计（按库鉴权）。
 */
export function listMemories(scope: string, opts: ListMemoriesOptions = {}): {
  ok: true;
  scope: string;
  total: number;
  nextCursor: string | null;
  items: MemoryListItem[];
} {
  const bucket = opts.bucket;
  if (bucket !== undefined && bucket !== 'unclassified') {
    throw new GovernanceError('ANCHOR_INVALID', 'bucket 只支持 unclassified');
  }
  if (bucket !== 'unclassified' && !opts.anchorId) {
    throw new GovernanceError('ANCHOR_INVALID', '需要 anchorId（或 bucket=unclassified）');
  }
  if (opts.state !== undefined && !API_MEMORY_STATES.has(opts.state)) {
    throw new GovernanceError('ANCHOR_INVALID', `state 不合法（可用：${[...API_MEMORY_STATES].join(' / ')}）`);
  }
  const store = readAnchorStore(scope);
  const now = Date.now();
  const items: MemoryListItem[] = [];
  let state: { memories: AutoMemory[] } | null = null;
  try {
    state = snapshot(scope);
  } catch {
    state = null;
  }
  for (const m of state?.memories ?? []) {
    const resolvedAnchorId = resolveAnchorId(store, m);
    const apiState = autoApiState(m, now);
    if (bucket === 'unclassified') {
      if (!isUnclassifiedInWindow(m, now)) continue;
    } else if (resolvedAnchorId !== opts.anchorId) continue;
    if (opts.state && apiState !== opts.state) continue;
    items.push({
      id: m.id,
      source: 'auto',
      title: m.title,
      anchorId: m.state === 'unclassified' ? null : resolvedAnchorId,
      anchorName: m.anchor,
      eventId: m.event ?? null,
      state: apiState,
      expiresAt: m.expiresAt,
      expiresSource: m.expiresAt === null ? null : (m.policySnapshot?.source ?? null),
      version: m.version,
      createdAt: m.created,
      updatedAt: m.updatedAt ?? m.created,
      ...(m.missingVerification ? { missingVerification: m.missingVerification } : {}),
      allowedActions: allowedActionsForMemory(m, apiState),
    });
  }
  for (const r of readMemories(scope)) {
    if (bucket === 'unclassified') continue;
    const resolvedAnchorId = resolveAnchorId(store, { anchor: r.anchor });
    if (resolvedAnchorId !== opts.anchorId) continue;
    if (opts.state && opts.state !== 'permanent') continue;
    items.push({
      id: r.id,
      source: 'manual',
      title: r.title,
      anchorId: resolvedAnchorId,
      anchorName: r.anchor,
      eventId: null,
      state: 'permanent',
      expiresAt: null,
      expiresSource: null,
      version: 1,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      allowedActions: ['edit', 'delete'],
    });
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const total = items.length;
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
  let offset = 0;
  if (opts.cursor) {
    try {
      const parsed = JSON.parse(Buffer.from(opts.cursor, 'base64url').toString('utf8')) as { o?: unknown };
      if (typeof parsed.o === 'number' && Number.isInteger(parsed.o) && parsed.o >= 0) offset = parsed.o;
    } catch { /* 非法游标按第一页 */ }
  }
  const page = items.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const nextCursor = nextOffset < total ? Buffer.from(JSON.stringify({ o: nextOffset })).toString('base64url') : null;
  return { ok: true, scope, total, nextCursor, items: page };
}



/* ════════════════ 注册 / 编辑 / 库默认 ════════════════ */

function assertNameAvailable(store: AnchorStoreFile, name: string, aliases: string[], selfId: string | null): void {
  const wanted = new Set<string>([normalizeAnchorName(name), ...aliases.map(normalizeAnchorName)]);
  wanted.delete('');
  for (const a of store.anchors) {
    if (a.kind !== 'normal' || a.id === selfId) continue;
    const owned = anchorNormNames(a);
    for (const n of wanted) {
      if (owned.has(n)) {
        throw new GovernanceError('NAME_TAKEN', `锚点名称或别名「${n}」已被「${a.name}」占用`, { anchorId: a.id });
      }
    }
  }
}

function newAnchorId(): string {
  return 'a_' + randomBytes(6).toString('hex');
}

export interface RegisterAnchorInput {
  name: unknown;
  aliases?: unknown;
  description?: unknown;
  policy?: unknown;
  aiMode?: unknown;
}

export async function registerAnchor(scope: string, input: RegisterAnchorInput, actor = 'local'): Promise<AnchorView> {
  return withScopeWriteLockRetry(scope, ANCHOR_OP, async () => {
    await recoverPendingChanges(scope);
    const store = readAnchorStore(scope);
    const name = validateAnchorName(input.name);
    const aliases = validateAnchorAliases(input.aliases, name);
    assertNameAvailable(store, name, aliases, null);
    const policy = validateAnchorPolicy('normal', input.policy);
    const aiMode = input.aiMode === undefined ? 'approve' : validateAiMode(input.aiMode);
    const now = Date.now();
    const anchor: AnchorRecord = {
      id: newAnchorId(),
      kind: 'normal',
      name,
      aliases,
      description: validateDescription(input.description),
      status: 'active',
      policy,
      aiMode,
      permanentGrant: null,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    store.anchors.push(anchor);
    writeAnchorStore(scope, store);
    const counts = countMemories(scope, store, now);
    return normalAnchorView(anchor, store, counts);
  });
}

export interface EditAnchorInput {
  expectedRevision?: number;
  name?: unknown;
  aliases?: unknown;
  description?: unknown;
  status?: unknown;
  policy?: unknown;
  aiMode?: unknown;
  permanentGrant?: unknown;
}

export async function editAnchor(scope: string, id: string, input: EditAnchorInput, actor = 'local'): Promise<AnchorView> {
  return withScopeWriteLockRetry(scope, ANCHOR_OP, async () => {
    await recoverPendingChanges(scope);
    const store = readAnchorStore(scope);
    if (id.startsWith(EVENT_ANCHOR_PREFIX)) {
      if (input.name !== undefined || input.aliases !== undefined || input.description !== undefined || input.status !== undefined) {
        throw new GovernanceError('ANCHOR_INVALID', '事件锚点的名称与启停状态由事件同步，只能修改有效期策略、AI 写入模式与永久授权');
      }
      const ev = findEventForAnchor(scope, id);
      if (!ev) throw new GovernanceError('ANCHOR_NOT_FOUND', `事件锚点对应的事件不存在：${id}`);
      const now = Date.now();
      const anchor = ensureEventAnchorRecord(scope, store, id, now)!;
      if (input.expectedRevision !== undefined && anchor.revision !== input.expectedRevision) {
        throw new GovernanceError('REVISION_CONFLICT', `锚点已被修改（当前 revision ${anchor.revision}）`, { currentRevision: anchor.revision });
      }
      let nextGrant = anchor.permanentGrant;
      if (input.permanentGrant !== undefined) {
        if (input.permanentGrant === true) {
          nextGrant = { grantedBy: actor, grantedAt: now, policyRevision: anchor.revision + 1 };
        } else if (input.permanentGrant === null || input.permanentGrant === false) {
          nextGrant = null;
        } else {
          throw new GovernanceError('ANCHOR_INVALID', 'permanentGrant 只能是 true / false / null');
        }
      }
      const beforeDelta = { policy: clonePolicy(anchor.policy), permanentGrant: cloneGrant(anchor.permanentGrant), status: anchor.status };
      if (input.policy !== undefined) anchor.policy = validateAnchorPolicy('event', input.policy);
      if (input.aiMode !== undefined) anchor.aiMode = validateAiMode(input.aiMode);
      if (anchor.policy.kind !== 'permanent') nextGrant = null;
      anchor.permanentGrant = nextGrant;
      const afterDelta = { policy: clonePolicy(anchor.policy), permanentGrant: cloneGrant(anchor.permanentGrant), status: anchor.status };
      const beforeRevision = anchor.revision;
      anchor.revision += 1;
      anchor.updatedAt = now;
      writeAnchorStore(scope, store);
      if (!deepEqual(beforeDelta, afterDelta)) {
        const doc = readChanges(scope);
        doc.items.push({
          changeId: 'c_' + randomBytes(8).toString('hex'),
          at: now,
          actor,
          operation: 'edit',
          targetIds: [anchor.id],
          before: { anchors: [{ anchorId: anchor.id, ...beforeDelta }] },
          after: { anchors: [{ anchorId: anchor.id, ...afterDelta }] },
          affectedCount: 1,
          undoable: true,
          undoReason: null,
          requestId: 'edit-' + randomUUID(),
          status: 'committed',
          payloadHash: '',
          anchorChanges: [{ anchorId: anchor.id, beforeRevision, afterRevision: anchor.revision, before: beforeDelta, after: afterDelta }],
          memoryChanges: [],
        });
        writeChanges(scope, doc);
      }
      const closed = isEventClosed(ev) || isEventTerminated(ev);
      const counts = countMemories(scope, store, now);
      return eventRecordView(ev, closed, closed || isEventArchived(ev), anchor, store, counts.get(anchor.id));
    }
    const anchor = store.anchors.find((a) => a.id === id && a.kind === 'normal');
    if (!anchor) throw new GovernanceError('ANCHOR_NOT_FOUND', `锚点不存在：${id}`);
    if (anchor.status === 'merged') throw new GovernanceError('ANCHOR_INVALID', '锚点已合并到其他锚点，不能再编辑');
    if (input.expectedRevision !== undefined && anchor.revision !== input.expectedRevision) {
      throw new GovernanceError('REVISION_CONFLICT', `锚点已被修改（当前 revision ${anchor.revision}）`, { currentRevision: anchor.revision });
    }
    const now = Date.now();
    const nextName = input.name !== undefined ? validateAnchorName(input.name) : anchor.name;
    const renamed = normalizeAnchorName(nextName) !== normalizeAnchorName(anchor.name);
    let aliases = input.aliases !== undefined ? validateAnchorAliases(input.aliases, nextName) : [...anchor.aliases];
    if (renamed) {
      const oldNorm = normalizeAnchorName(anchor.name);
      if (!aliases.some((a) => normalizeAnchorName(a) === oldNorm)) aliases = [...aliases, anchor.name];
    }
    assertNameAvailable(store, nextName, aliases, anchor.id);
    if (input.status !== undefined && input.status !== 'active' && input.status !== 'disabled') {
      throw new GovernanceError('ANCHOR_INVALID', '锚点状态只能是 active / disabled');
    }
    let nextPolicy = anchor.policy;
    if (input.policy !== undefined) nextPolicy = validateAnchorPolicy('normal', input.policy);
    const nextAiMode = input.aiMode !== undefined ? validateAiMode(input.aiMode) : anchor.aiMode;
    let nextGrant = anchor.permanentGrant;
    if (input.permanentGrant !== undefined) {
      if (input.permanentGrant === true) {
        nextGrant = { grantedBy: actor, grantedAt: now, policyRevision: anchor.revision + 1 };
      } else if (input.permanentGrant === null || input.permanentGrant === false) {
        nextGrant = null;
      } else {
        throw new GovernanceError('ANCHOR_INVALID', 'permanentGrant 只能是 true / false / null');
      }
    }
    if (input.policy !== undefined && nextPolicy.kind !== 'permanent') nextGrant = null;
    const beforeDelta = { policy: clonePolicy(anchor.policy), permanentGrant: cloneGrant(anchor.permanentGrant), status: anchor.status };
    anchor.name = nextName;
    anchor.aliases = aliases;
    if (input.description !== undefined) anchor.description = validateDescription(input.description);
    if (input.status !== undefined) anchor.status = input.status as AnchorStatus;
    anchor.policy = nextPolicy;
    anchor.aiMode = nextAiMode;
    anchor.permanentGrant = nextGrant;
    const afterDelta = { policy: clonePolicy(anchor.policy), permanentGrant: cloneGrant(anchor.permanentGrant), status: anchor.status };
    const beforeRevision = anchor.revision;
    anchor.revision += 1;
    anchor.updatedAt = now;
    writeAnchorStore(scope, store);
    // Q17：直接编辑策略 / 授权 / 状态时补审计记录，保证可追溯、可撤销（与预演提交同口径）
    if (!deepEqual(beforeDelta, afterDelta)) {
      const doc = readChanges(scope);
      doc.items.push({
        changeId: 'c_' + randomBytes(8).toString('hex'),
        at: now,
        actor,
        operation: 'edit',
        targetIds: [anchor.id],
        before: { anchors: [{ anchorId: anchor.id, ...beforeDelta }] },
        after: { anchors: [{ anchorId: anchor.id, ...afterDelta }] },
        affectedCount: 1,
        undoable: true,
        undoReason: null,
        requestId: 'edit-' + randomUUID(),
        status: 'committed',
        payloadHash: '',
        anchorChanges: [{ anchorId: anchor.id, beforeRevision, afterRevision: anchor.revision, before: beforeDelta, after: afterDelta }],
        memoryChanges: [],
      });
      writeChanges(scope, doc);
    }
    const counts = countMemories(scope, store, now);
    return normalAnchorView(anchor, store, counts);
  });
}

export function getDefaults(scope: string): { ok: true; scope: string; defaults: AnchorDefaults } {
  const store = readAnchorStore(scope);
  return { ok: true, scope, defaults: store.defaults };
}

export interface SetDefaultsInput {
  expectedRevision?: number;
  normal?: unknown;
  event?: unknown;
}

export async function setDefaults(scope: string, input: SetDefaultsInput, actor = 'local'): Promise<{ ok: true; scope: string; defaults: AnchorDefaults }> {
  return withScopeWriteLockRetry(scope, ANCHOR_OP, async () => {
    await recoverPendingChanges(scope);
    const store = readAnchorStore(scope);
    if (input.expectedRevision !== undefined && store.defaults.revision !== input.expectedRevision) {
      throw new GovernanceError('REVISION_CONFLICT', `库默认策略已被修改（当前 revision ${store.defaults.revision}）`, { currentRevision: store.defaults.revision });
    }
    const normal = validateDefaultsNormal(input.normal);
    const event = validateDefaultsEvent(input.event);
    store.defaults = { normal, event, revision: store.defaults.revision + 1 };
    writeAnchorStore(scope, store);
    return { ok: true, scope, defaults: store.defaults };
  });
}

/* ════════════════ 预演 / 提交 / 撤销 ════════════════ */

function payloadHashOf(scope: string, operation: string, targetIds: string[], payload: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify({ scope, operation, targetIds: [...targetIds].sort(), payload }))
    .digest('hex');
}

function cloneGrant(g: PermanentGrant | null | undefined): PermanentGrant | null {
  return g ? { ...g } : null;
}

function clonePolicy(p: AnchorPolicy): AnchorPolicy {
  return p.days === undefined ? { kind: p.kind } : { kind: p.kind, days: p.days };
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function emptySkipped(): Record<string, number> {
  return {};
}

function bumpSkipped(skipped: Record<string, number>, reason: string): void {
  skipped[reason] = (skipped[reason] ?? 0) + 1;
}

export interface PreviewChangeInput {
  operation?: unknown;
  targetIds?: unknown;
  expectedVersions?: unknown;
  payload?: unknown;
}

export interface PreviewChangeResult {
  ok: true;
  operation: string;
  previewId: string;
  expiresAt: string;
  total: number;
  expireNow: number;
  remainActive: number;
  skipped: Record<string, number>;
  items: PreviewItem[];
}

export interface PreviewChangeResult {
  ok: true;
  previewId: string;
  expiresAt: string;
  total: number;
  expireNow: number;
  remainActive: number;
  skipped: Record<string, number>;
  items: PreviewItem[];
  conflicts?: AliasConflict[];
}

export async function previewChange(scope: string, input: PreviewChangeInput, actor = 'local'): Promise<PreviewChangeResult> {
  const operation = input.operation;
  if (operation !== 'policy' && operation !== 'disable' && operation !== 'merge' && operation !== 'classify') {
    throw new GovernanceError('ANCHOR_INVALID', 'operation 只能是 policy / disable / merge / classify');
  }
  if (!Array.isArray(input.targetIds) || input.targetIds.length === 0 || input.targetIds.some((v) => typeof v !== 'string')) {
    throw new GovernanceError('ANCHOR_INVALID', 'targetIds 必须是非空字符串数组');
  }
  const targetIds = [...new Set(input.targetIds as string[])];
  const expectedVersions = (input.expectedVersions && typeof input.expectedVersions === 'object' && !Array.isArray(input.expectedVersions))
    ? (input.expectedVersions as Record<string, unknown>)
    : {};
  const payload = (input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload))
    ? (input.payload as { policy?: unknown; applyTo?: unknown; targetAnchorId?: unknown; anchorId?: unknown })
    : {};
  const rawPolicy = payload.policy;
  let applyTo: 'future' | 'future_and_existing' = 'future';
  if (operation === 'policy') {
    if (payload.applyTo !== undefined) {
      if (payload.applyTo !== 'future' && payload.applyTo !== 'future_and_existing') {
        throw new GovernanceError('ANCHOR_INVALID', 'applyTo 只能是 future / future_and_existing');
      }
      applyTo = payload.applyTo;
    }
  }

  return withScopeWriteLockRetry(scope, ANCHOR_OP, async () => {
    await recoverPendingChanges(scope);
    const store = readAnchorStore(scope);
    const now = Date.now();
    const anchorChanges: AnchorFieldChange[] = [];
    const items: PreviewItem[] = [];
    const memoryChanges: MemoryFieldChange[] = [];
    const manualChanges: ManualMemoryChange[] = [];
    const conflicts: AliasConflict[] = [];
    const skipped = emptySkipped();
    let expireNow = 0;
    let remainActive = 0;
    let state: { memories: AutoMemory[] } | null = null;
    const loadState = () => {
      if (state === null) {
        try {
          state = snapshot(scope);
        } catch {
          state = { memories: [] };
        }
      }
      return state;
    };
    const checkExpected = (id: string, anchor: AnchorRecord) => {
      const expected = expectedVersions[id];
      if (expected !== undefined && expected !== anchor.revision) {
        throw new GovernanceError('REVISION_CONFLICT', `锚点「${anchor.name}」已被修改（当前 revision ${anchor.revision}）`, { anchorId: id, currentRevision: anchor.revision });
      }
    };
    const requireNormal = (id: string): AnchorRecord => {
      if (id.startsWith(EVENT_ANCHOR_PREFIX)) throw new GovernanceError('ANCHOR_INVALID', '事件锚点不能参与该变更');
      const anchor = store.anchors.find((a) => a.id === id && a.kind === 'normal');
      if (!anchor) throw new GovernanceError('ANCHOR_NOT_FOUND', `锚点不存在：${id}`);
      if (anchor.status === 'merged') throw new GovernanceError('ANCHOR_INVALID', `锚点「${anchor.name}」已合并，不能再参与变更`);
      return anchor;
    };
    const requirePolicyTarget = (id: string): AnchorRecord => {
      if (!id.startsWith(EVENT_ANCHOR_PREFIX)) return requireNormal(id);
      if (operation !== 'policy') throw new GovernanceError('ANCHOR_INVALID', '事件锚点不能参与该变更');
      const existing = store.anchors.find((a) => a.id === id && a.kind === 'event');
      if (existing) return existing;
      const ev = findEventForAnchor(scope, id);
      if (!ev) throw new GovernanceError('ANCHOR_NOT_FOUND', `事件锚点对应的事件不存在：${id}`);
      return baseEventAnchorRecord(ev, isEventClosed(ev) || isEventTerminated(ev), now);
    };

    if (operation === 'merge') {
      const targetAnchorId = typeof payload.targetAnchorId === 'string' ? payload.targetAnchorId : '';
      if (!targetAnchorId || !targetIds.includes(targetAnchorId) || targetIds.length < 2) {
        throw new GovernanceError('ANCHOR_INVALID', '合并需要至少两个锚点，且 targetAnchorId 必须在所选锚点内');
      }
      const target = requireNormal(targetAnchorId);
      if (target.status !== 'active') throw new GovernanceError('ANCHOR_INVALID', `目标锚点「${target.name}」未启用，不能作为合并目标`);
      checkExpected(target.id, target);
      const sources = targetIds.filter((id) => id !== targetAnchorId).map((id) => {
        const a = requireNormal(id);
        if (a.status !== 'active') throw new GovernanceError('ANCHOR_INVALID', `源锚点「${a.name}」未启用，不能合并`);
        checkExpected(id, a);
        return a;
      });
      const mergedNorm = new Set<string>();
      const addNorm = (v: string) => {
        const n = normalizeAnchorName(v);
        if (n) mergedNorm.add(n);
      };
      addNorm(target.name);
      for (const n of target.aliases) addNorm(n);
      for (const src of sources) {
        addNorm(src.name);
        for (const n of src.aliases) addNorm(n);
      }
      for (const other of store.anchors) {
        if (other.kind !== 'normal' || other.status === 'merged') continue;
        if (other.id === target.id || sources.some((src) => src.id === other.id)) continue;
        for (const n of anchorNormNames(other)) {
          if (mergedNorm.has(n)) conflicts.push({ name: n, anchorId: other.id, anchorName: other.name });
        }
      }
      if (conflicts.length) bumpSkipped(skipped, 'aliasConflict');
      const mergedAliases = [...target.aliases];
      const aliasSeen = new Set([normalizeAnchorName(target.name), ...target.aliases.map(normalizeAnchorName)].filter(Boolean));
      for (const src of sources) {
        for (const n of [src.name, ...src.aliases]) {
          const norm = normalizeAnchorName(n);
          if (!norm || aliasSeen.has(norm)) continue;
          aliasSeen.add(norm);
          mergedAliases.push(n);
        }
      }
      anchorChanges.push({
        anchorId: target.id,
        beforeRevision: target.revision,
        afterRevision: target.revision + 1,
        before: { aliases: [...target.aliases] },
        after: { aliases: mergedAliases },
      });
      for (const src of sources) {
        anchorChanges.push({
          anchorId: src.id,
          beforeRevision: src.revision,
          afterRevision: src.revision + 1,
          before: { status: 'active' },
          after: { status: 'merged', mergedInto: target.id },
        });
      }
      const sourceIds = new Set(sources.map((src) => src.id));
      const db = loadState();
      for (const m of db.memories) {
        const resolved = resolveAnchorId(store, m);
        if (!sourceIds.has(resolved)) continue;
        items.push({
          memoryId: m.id, anchorId: resolved, state: m.state, currentExpiresAt: m.expiresAt,
          nextExpiresAt: m.expiresAt, effect: 'moved', reason: null, version: m.version,
        });
        memoryChanges.push({
          memoryId: m.id,
          anchorId: resolved,
          before: { expiresAt: m.expiresAt, policySnapshot: m.policySnapshot ?? null, version: m.version, anchorId: m.anchorId ?? null, anchor: m.anchor },
          // 只换分类：不改正文 / 期限 / 版本（不改变投递键，原事实不重复推送）
          after: { expiresAt: m.expiresAt, policySnapshot: m.policySnapshot ?? null, version: m.version, anchorId: target.id, anchor: target.name },
        });
      }
      for (const r of readMemories(scope)) {
        const resolved = resolveAnchorId(store, { anchor: r.anchor });
        if (!sourceIds.has(resolved)) continue;
        items.push({
          memoryId: r.id, anchorId: resolved, state: 'permanent', currentExpiresAt: null,
          nextExpiresAt: null, effect: 'moved', reason: null, version: 1,
        });
        manualChanges.push({ id: r.id, before: { anchor: r.anchor }, after: { anchor: target.name } });
      }
    } else if (operation === 'classify') {
      if (targetIds.length !== 1) throw new GovernanceError('ANCHOR_INVALID', '归类一次只能指定一条待归类记忆');
      const anchorId = typeof payload.anchorId === 'string' ? payload.anchorId : '';
      if (!anchorId || anchorId.startsWith(EVENT_ANCHOR_PREFIX)) throw new GovernanceError('ANCHOR_INVALID', '待归类只能移入启用的普通锚点');
      const anchor = store.anchors.find((a) => a.id === anchorId && a.kind === 'normal' && a.status === 'active');
      if (!anchor) throw new GovernanceError('ANCHOR_NOT_FOUND', '目标普通锚点不存在或已停用');
      checkExpected(anchor.id, anchor);
      const db = loadState();
      const m = db.memories.find((x) => x.id === targetIds[0]);
      if (!m) throw new GovernanceError('MEMORY_NOT_FOUND', `记忆不存在：${targetIds[0]}`);
      if (m.state !== 'unclassified') throw new GovernanceError('MEMORY_IMMUTABLE', '只有待归类记忆可以归类');
      if (m.expiresAt !== null && m.expiresAt <= now) throw new GovernanceError('ANCHOR_INVALID', '待归类记忆已过期，不能归类');
      const resolved = resolveAnchorPolicy(anchor, store.defaults);
      const snap = policySnapshotOf(resolved, now, store.defaults.revision);
      items.push({
        memoryId: m.id, anchorId: anchor.id, state: 'unclassified', currentExpiresAt: m.expiresAt,
        nextExpiresAt: m.expiresAt, effect: 'classified', reason: null, version: m.version,
      });
      memoryChanges.push({
        memoryId: m.id,
        anchorId: anchor.id,
        before: { expiresAt: m.expiresAt, policySnapshot: m.policySnapshot ?? null, version: m.version, anchorId: null, anchor: m.anchor },
        // 沿用原到期日（不延长）；策略快照更新为目标锚点当前策略
        after: { expiresAt: m.expiresAt, policySnapshot: snap, version: m.version + 1, anchorId: anchor.id, anchor: anchor.name },
      });
    } else {
      for (const id of targetIds) {
        const anchor = requirePolicyTarget(id);
        checkExpected(id, anchor);
        const before = { policy: clonePolicy(anchor.policy), permanentGrant: cloneGrant(anchor.permanentGrant), status: anchor.status };
        const after = { ...before };
        if (operation === 'policy') {
          after.policy = validateAnchorPolicy(anchor.kind, rawPolicy);
          if (after.policy.kind !== 'permanent') after.permanentGrant = null;
        } else if (operation === 'disable') {
          after.status = 'disabled';
        }
        if (deepEqual(before, after)) continue;
        anchorChanges.push({
          anchorId: id,
          beforeRevision: anchor.revision,
          afterRevision: anchor.revision + 1,
          before,
          after,
        });
      }
      if (anchorChanges.length === 0) {
        throw new GovernanceError('ANCHOR_INVALID', '没有可变更的锚点（策略与当前一致或目标已停用）');
      }
      if (operation === 'policy' && applyTo === 'future_and_existing') {
        const db = loadState();
        const targetSet = new Set(anchorChanges.map((c) => c.anchorId));
        for (const m of db.memories) {
          const anchorId = resolveAnchorId(store, m);
          if (!targetSet.has(anchorId)) continue;
          const base: PreviewItem = {
            memoryId: m.id,
            anchorId,
            state: m.state,
            currentExpiresAt: m.expiresAt,
            nextExpiresAt: null,
            effect: 'skipped',
            reason: null,
            version: m.version,
          };
          if (m.locked === true) {
            bumpSkipped(skipped, 'locked');
            items.push({ ...base, reason: 'locked' });
            continue;
          }
          if (m.state === 'disabled') {
            bumpSkipped(skipped, 'disabled');
            items.push({ ...base, reason: 'disabled' });
            continue;
          }
          if (m.state === 'archived') {
            bumpSkipped(skipped, 'archived');
            items.push({ ...base, reason: 'archived' });
            continue;
          }
          if (m.state !== 'active') {
            bumpSkipped(skipped, 'not_effective');
            items.push({ ...base, reason: 'not_effective' });
            continue;
          }
          if (m.expiresAt !== null && m.expiresAt <= now) {
            bumpSkipped(skipped, 'expired');
            items.push({ ...base, reason: 'expired' });
            continue;
          }
          const firstEffectiveAt = m.firstEffectiveAt ?? m.created;
          const ac = anchorChanges.find((c) => c.anchorId === anchorId);
          const storedTarget = store.anchors.find((a) => a.id === anchorId);
          const tmpTarget: AnchorRecord = {
            ...(storedTarget ?? {
              id: anchorId,
              kind: anchorId.startsWith(EVENT_ANCHOR_PREFIX) ? 'event' : 'normal',
              name: anchorId,
              aliases: [],
              description: '',
              status: 'active',
              aiMode: 'direct',
              permanentGrant: null,
              createdAt: now,
              updatedAt: now,
            }),
            policy: ac!.after.policy!,
            revision: ac?.afterRevision ?? storedTarget?.revision ?? 1,
          };
          const resolved: ResolvedPolicy = resolveAnchorPolicy(tmpTarget, store.defaults);
          const nextExpiresAt = computeExpiresAt(firstEffectiveAt, resolved, m.hardDeadline ?? null);
          const nextSnapshot = policySnapshotOf(resolved, now, store.defaults.revision);
          if (nextExpiresAt !== null && nextExpiresAt <= now) {
            expireNow += 1;
            items.push({ ...base, nextExpiresAt, effect: 'expire_now', reason: null });
            memoryChanges.push({
              memoryId: m.id,
              anchorId,
              before: { expiresAt: m.expiresAt, policySnapshot: m.policySnapshot ?? null, version: m.version },
              after: { expiresAt: nextExpiresAt, policySnapshot: nextSnapshot, version: m.version + 1 },
            });
          } else {
            remainActive += 1;
            items.push({ ...base, nextExpiresAt, effect: 'remain_active', reason: null });
            if (!deepEqual(m.expiresAt, nextExpiresAt) || !deepEqual(m.policySnapshot ?? null, nextSnapshot)) {
              memoryChanges.push({
                memoryId: m.id,
                anchorId,
                before: { expiresAt: m.expiresAt, policySnapshot: m.policySnapshot ?? null, version: m.version },
                after: { expiresAt: nextExpiresAt, policySnapshot: nextSnapshot, version: m.version + 1 },
              });
            }
          }
        }
      }
    }

    const previewId = 'p_' + randomBytes(8).toString('hex');
    const expiresAt = now + ANCHOR_PREVIEW_TTL_MS;
    const plan: PreviewPlan = {
      anchorChanges,
      memoryChanges,
      ...(manualChanges.length ? { manualChanges } : {}),
      ...(conflicts.length ? { conflicts } : {}),
      items,
      total: items.length,
      expireNow,
      remainActive,
      skipped,
    };
    const hashPayload = operation === 'policy'
      ? { policy: rawPolicy !== undefined ? anchorChanges[0]?.after.policy ?? null : undefined, applyTo }
      : operation === 'merge'
        ? { targetAnchorId: payload.targetAnchorId }
        : operation === 'classify'
          ? { anchorId: payload.anchorId }
          : {};
    const stored: StoredPreview = {
      previewId,
      scope,
      actor,
      createdAt: now,
      expiresAt,
      operation,
      targetIds,
      payloadHash: payloadHashOf(scope, operation, targetIds, hashPayload),
      plan,
    };
    // Q43：预演表惰性清理过期项并限制上限，避免放弃预演导致常驻泄漏
    for (const [key, val] of previews) if (val.expiresAt <= now) previews.delete(key);
    while (previews.size >= 500) {
      const oldest = previews.keys().next().value as string | undefined;
      if (!oldest) break;
      previews.delete(oldest);
    }
    previews.set(previewId, stored);
    return {
      ok: true,
      operation,
      previewId,
      expiresAt: new Date(expiresAt).toISOString(),
      total: plan.total,
      expireNow: plan.expireNow,
      remainActive: plan.remainActive,
      skipped: plan.skipped,
      items: plan.items,
      ...(conflicts.length ? { conflicts } : {}),
    };
  });
}

export interface ApplyChangeInput {
  previewId?: unknown;
  requestId?: unknown;
  confirmExisting?: unknown;
  confirmExpireNow?: unknown;
  confirmIds?: unknown;
}

export interface ApplyChangeResult {
  ok: true;
  changeId: string;
  counts: { expireNow: number; remainActive: number; skipped: Record<string, number> };
  revisions: Record<string, number>;
  duplicate?: true;
}

function publicChangeRecord(rec: AnchorChangeRecord): Record<string, unknown> {
  return {
    changeId: rec.changeId,
    at: rec.at,
    actor: rec.actor,
    operation: rec.operation,
    targetIds: rec.targetIds,
    before: rec.before,
    after: rec.after,
    affectedCount: rec.affectedCount,
    undoable: rec.undoable,
    undoReason: rec.undoReason,
    requestId: rec.requestId,
    ...(rec.undoOf ? { undoOf: rec.undoOf } : {}),
    ...(rec.undoneBy ? { undoneBy: rec.undoneBy } : {}),
  };
}

async function applyMemoryChangesAsync(
  scope: string,
  changes: MemoryFieldChange[],
  now: number,
  strict: boolean,
): Promise<void> {
  if (changes.length === 0) return;
  await transaction(scope, (db) => {
    for (const mc of changes) {
      const m = db.memories.find((x) => x.id === mc.memoryId);
      if (!m) {
        if (strict) throw new GovernanceError('PREVIEW_STALE', `记忆已不存在：${mc.memoryId}`);
        continue;
      }
      if (m.version !== mc.before.version) {
        if (strict) throw new GovernanceError('PREVIEW_STALE', `记忆已被修改：${mc.memoryId}`, { memoryId: mc.memoryId, currentVersion: m.version });
        continue;
      }
      m.expiresAt = mc.after.expiresAt;
      m.policySnapshot = mc.after.policySnapshot ?? undefined;
      if (mc.after.anchorId !== undefined) {
        if (mc.after.anchorId === null) delete m.anchorId;
        else m.anchorId = mc.after.anchorId;
      }
      if (mc.after.anchor !== undefined) m.anchor = mc.after.anchor;
      // 归属锚点变化时同步规范化事实键（Q58/Q40），避免后续去重引用旧锚点键
      if (mc.after.anchorId !== undefined && mc.after.anchorId !== null) {
        m.factKey = factKeyOf(mc.after.anchorId, m.condition, m.body);
      }
      m.version = mc.after.version;
      m.updatedAt = now;
    }
  });
}

async function applyManualChangesAsync(scope: string, changes: ManualMemoryChange[], strict: boolean): Promise<void> {
  if (changes.length === 0) return;
  const records = readMemories(scope);
  let dirty = false;
  for (const mc of changes) {
    const rec = records.find((r) => r.id === mc.id);
    if (!rec) {
      if (strict) throw new GovernanceError('PREVIEW_STALE', `记忆已不存在：${mc.id}`);
      continue;
    }
    if (rec.anchor !== mc.before.anchor) {
      if (strict) throw new GovernanceError('PREVIEW_STALE', `记忆已被修改：${mc.id}`, { memoryId: mc.id });
      continue;
    }
    // 只改分类不改正文 / 时间（不改变投递键，原事实不重复推送）
    rec.anchor = mc.after.anchor;
    dirty = true;
  }
  if (dirty) writeMemories(scope, records);
}

function applyAnchorDelta(anchor: AnchorRecord, delta: AnchorFieldDelta): void {
  if (delta.policy) anchor.policy = clonePolicy(delta.policy);
  if (delta.permanentGrant !== undefined) anchor.permanentGrant = cloneGrant(delta.permanentGrant);
  if (delta.status) anchor.status = delta.status;
  if (delta.aliases) anchor.aliases = [...delta.aliases];
  if (delta.mergedInto !== undefined) {
    if (delta.mergedInto === null) delete anchor.mergedInto;
    else anchor.mergedInto = delta.mergedInto;
  }
}

export async function applyChange(scope: string, input: ApplyChangeInput, actor = 'local'): Promise<ApplyChangeResult> {
  const previewId = typeof input.previewId === 'string' ? input.previewId : '';
  const requestId = typeof input.requestId === 'string' && input.requestId.trim() ? input.requestId.trim() : '';
  if (!previewId) throw new GovernanceError('ANCHOR_INVALID', '缺少 previewId');
  if (!requestId || requestId.length > 100) throw new GovernanceError('ANCHOR_INVALID', 'requestId 必填（≤100 字）');
  return withScopeWriteLockRetry(scope, ANCHOR_OP, async () => {
    await recoverPendingChanges(scope);
    const now = Date.now();
    const doc = readChanges(scope);
    const sameRequest = doc.items.find((r) => r.requestId === requestId);
    if (sameRequest) {
      // 幂等重放：同一 requestId 且同一预演（同负载）→ 返回原结果；换负载拒绝
      if (sameRequest.sourcePreviewId !== previewId) {
        throw new GovernanceError('REVISION_CONFLICT', '同一 requestId 对应不同负载，拒绝重复提交');
      }
      const revisions: Record<string, number> = {};
      for (const ac of sameRequest.anchorChanges) revisions[ac.anchorId] = ac.afterRevision;
      return {
        ok: true,
        changeId: sameRequest.changeId,
        counts: {
          expireNow: sameRequest.resultCounts?.expireNow ?? 0,
          remainActive: sameRequest.resultCounts?.remainActive ?? 0,
          skipped: sameRequest.skipped ?? {},
        },
        revisions,
        duplicate: true,
      };
    }
    const preview = previews.get(previewId);
    if (!preview || preview.scope !== scope) throw new GovernanceError('PREVIEW_STALE', '预演不存在或不属于当前库，请重新预演');
    if (preview.expiresAt <= now) {
      previews.delete(previewId);
      throw new GovernanceError('PREVIEW_STALE', '预演已过期，请重新预演');
    }
    const confirmExpireNow = typeof input.confirmExpireNow === 'number' ? input.confirmExpireNow : undefined;
    if (preview.plan.expireNow > 0 && confirmExpireNow !== preview.plan.expireNow && input.confirmExisting !== true) {
      throw new GovernanceError('ANCHOR_INVALID', `提交需要确认立即过期的记忆数量（confirmExpireNow=${preview.plan.expireNow}）`);
    }
    if (preview.plan.conflicts?.length) {
      throw new GovernanceError('NAME_TAKEN', `合并存在别名冲突：${preview.plan.conflicts.map((c) => c.name).join('、')}`, { conflicts: preview.plan.conflicts });
    }
    const store = readAnchorStore(scope);
    for (const ac of preview.plan.anchorChanges) {
      const anchor = store.anchors.find((a) => a.id === ac.anchorId) ?? ensureEventAnchorRecord(scope, store, ac.anchorId, now);
      if (!anchor || anchor.revision !== ac.beforeRevision) {
        throw new GovernanceError('PREVIEW_STALE', `锚点已被修改，请重新预演：${ac.anchorId}`);
      }
    }
    let state: { memories: AutoMemory[] } | null = null;
    try {
      state = snapshot(scope);
    } catch {
      state = null;
    }
    for (const mc of preview.plan.memoryChanges) {
      const m = state?.memories.find((x) => x.id === mc.memoryId);
      if (!m || m.version !== mc.before.version || !deepEqual(m.expiresAt, mc.before.expiresAt)) {
        throw new GovernanceError('PREVIEW_STALE', `记忆已被修改，请重新预演：${mc.memoryId}`);
      }
      if (mc.before.anchorId !== undefined && (m.anchorId ?? null) !== mc.before.anchorId) {
        throw new GovernanceError('PREVIEW_STALE', `记忆归属已变化，请重新预演：${mc.memoryId}`);
      }
      if (mc.before.anchor !== undefined && m.anchor !== mc.before.anchor) {
        throw new GovernanceError('PREVIEW_STALE', `记忆归属已变化，请重新预演：${mc.memoryId}`);
      }
    }
    if (preview.plan.manualChanges?.length) {
      const records = readMemories(scope);
      for (const mc of preview.plan.manualChanges) {
        const rec = records.find((r) => r.id === mc.id);
        if (!rec || rec.anchor !== mc.before.anchor) {
          throw new GovernanceError('PREVIEW_STALE', `记忆已被修改，请重新预演：${mc.id}`);
        }
      }
    }
    const changeId = 'c_' + randomBytes(8).toString('hex');
    const record: AnchorChangeRecord = {
      changeId,
      at: now,
      actor,
      operation: preview.operation,
      targetIds: preview.targetIds,
      before: { anchors: preview.plan.anchorChanges.map((c) => ({ anchorId: c.anchorId, ...c.before })) },
      after: { anchors: preview.plan.anchorChanges.map((c) => ({ anchorId: c.anchorId, ...c.after })) },
      affectedCount: preview.plan.memoryChanges.length + preview.plan.anchorChanges.length + (preview.plan.manualChanges?.length ?? 0),
      undoable: true,
      undoReason: null,
      requestId,
      status: 'pending',
      payloadHash: preview.payloadHash,
      sourcePreviewId: previewId,
      anchorChanges: preview.plan.anchorChanges,
      memoryChanges: preview.plan.memoryChanges,
      ...(preview.plan.manualChanges?.length ? { manualChanges: preview.plan.manualChanges } : {}),
      ...(preview.plan.conflicts?.length ? { conflicts: preview.plan.conflicts } : {}),
      skipped: preview.plan.skipped,
      resultCounts: { expireNow: preview.plan.expireNow, remainActive: preview.plan.remainActive },
    };
    doc.items.push(record);
    writeChanges(scope, doc);
    let memoriesApplied = false;
    try {
      await applyMemoryChangesAsync(scope, preview.plan.memoryChanges, now, true);
      if (preview.plan.manualChanges?.length) await applyManualChangesAsync(scope, preview.plan.manualChanges, true);
      memoriesApplied = true;
      for (const ac of preview.plan.anchorChanges) {
        const anchor = store.anchors.find((a) => a.id === ac.anchorId) ?? ensureEventAnchorRecord(scope, store, ac.anchorId, now)!;
        applyAnchorDelta(anchor, ac.after);
        anchor.revision = ac.afterRevision;
        anchor.updatedAt = now;
      }
      writeAnchorStore(scope, store);
    } catch (err) {
      // Q42：仅在记忆尚未提交时撤回 pending 保证零写入；记忆已提交时保留 pending 供恢复补写锚点
      if (!memoriesApplied) {
        doc.items = doc.items.filter((r) => r.changeId !== changeId);
        writeChanges(scope, doc);
      }
      throw err;
    }
    record.status = 'committed';
    writeChanges(scope, doc);
    const revisions: Record<string, number> = {};
    for (const ac of preview.plan.anchorChanges) revisions[ac.anchorId] = ac.afterRevision;
    return {
      ok: true,
      changeId,
      counts: { expireNow: preview.plan.expireNow, remainActive: preview.plan.remainActive, skipped: preview.plan.skipped },
      revisions,
    };
  });
}

export interface ListChangesOptions {
  targetId?: string;
  cursor?: string;
  limit?: number;
}

export function listChanges(scope: string, opts: ListChangesOptions = {}): { ok: true; items: Record<string, unknown>[]; nextCursor: string | null } {
  const doc = readChanges(scope);
  let items = doc.items.filter((r) => r.status === 'committed');
  if (opts.targetId) items = items.filter((r) => r.targetIds.includes(String(opts.targetId)));
  items = [...items].reverse();
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
  let offset = 0;
  if (opts.cursor) {
    try {
      const parsed = JSON.parse(Buffer.from(opts.cursor, 'base64url').toString('utf8')) as { o?: unknown };
      if (typeof parsed.o === 'number' && Number.isInteger(parsed.o) && parsed.o >= 0) offset = parsed.o;
    } catch { /* 非法游标按第一页 */ }
  }
  const page = items.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const nextCursor = nextOffset < items.length ? Buffer.from(JSON.stringify({ o: nextOffset })).toString('base64url') : null;
  return { ok: true, items: page.map(publicChangeRecord), nextCursor };
}

export interface UndoChangeInput {
  expectedRevision?: unknown;
  requestId?: unknown;
}

export interface UndoChangeResult {
  ok: true;
  changeId: string;
  reversed: true;
  counts: { reverted: number; skipped: Record<string, number> };
  duplicate?: true;
}

export async function undoChange(scope: string, changeId: string, input: UndoChangeInput, actor = 'local'): Promise<UndoChangeResult> {
  const requestId = typeof input.requestId === 'string' && input.requestId.trim() ? input.requestId.trim() : '';
  if (!requestId || requestId.length > 100) throw new GovernanceError('ANCHOR_INVALID', 'requestId 必填（≤100 字）');
  return withScopeWriteLockRetry(scope, ANCHOR_OP, async () => {
    await recoverPendingChanges(scope);
    const doc = readChanges(scope);
    const sameRequest = doc.items.find((r) => r.requestId === requestId);
    if (sameRequest) {
      if (sameRequest.operation !== 'undo' || sameRequest.undoOf !== changeId) {
        throw new GovernanceError('REVISION_CONFLICT', '同一 requestId 对应不同负载，拒绝重复提交');
      }
      return {
        ok: true,
        changeId: sameRequest.changeId,
        reversed: true,
        counts: { reverted: sameRequest.affectedCount, skipped: {} },
        duplicate: true,
      };
    }
    const original = doc.items.find((r) => r.changeId === changeId);
    if (!original) throw new GovernanceError('ANCHOR_NOT_FOUND', `变更记录不存在：${changeId}`);
    if (original.operation === 'undo') throw new GovernanceError('UNDO_CONFLICT', '撤销操作不能再次撤销');
    if (original.undoneBy) throw new GovernanceError('UNDO_CONFLICT', '该变更已撤销');
    if (!original.undoable) throw new GovernanceError('UNDO_CONFLICT', original.undoReason ?? '该变更不可撤销');
    const now = Date.now();
    const store = readAnchorStore(scope);
    const expectedRevision = typeof input.expectedRevision === 'number' ? input.expectedRevision : undefined;
    if (expectedRevision !== undefined) {
      for (const ac of original.anchorChanges) {
        const anchor = store.anchors.find((a) => a.id === ac.anchorId);
        if (!anchor || anchor.revision !== expectedRevision) {
          throw new GovernanceError('REVISION_CONFLICT', '锚点版本已变化，请刷新后重试', { anchorId: ac.anchorId, currentRevision: anchor?.revision ?? null });
        }
      }
    }
    const anchorChanges: AnchorFieldChange[] = [];
    const skipped: Record<string, number> = {};
    for (const ac of original.anchorChanges) {
      const anchor = store.anchors.find((a) => a.id === ac.anchorId);
      if (!anchor) {
        bumpSkipped(skipped, 'missing');
        continue;
      }
      const before: AnchorFieldDelta = {};
      const after: AnchorFieldDelta = {};
      for (const field of ['policy', 'permanentGrant', 'status', 'aliases', 'mergedInto'] as const) {
        const was = ac.before[field];
        const is = ac.after[field];
        if (deepEqual(was, is)) continue;
        const current = field === 'policy' ? anchor.policy
          : field === 'permanentGrant' ? anchor.permanentGrant
            : field === 'status' ? anchor.status
              : field === 'aliases' ? anchor.aliases
                : (anchor.mergedInto ?? null);
        const expected = field === 'mergedInto' ? (is ?? null) : is;
        if (!deepEqual(current, expected)) {
          bumpSkipped(skipped, 'modified');
          continue;
        }
        if (field === 'policy') {
          before.policy = clonePolicy(is as AnchorPolicy);
          after.policy = clonePolicy(was as AnchorPolicy);
        } else if (field === 'permanentGrant') {
          before.permanentGrant = cloneGrant(is as PermanentGrant | null);
          after.permanentGrant = cloneGrant(was as PermanentGrant | null);
        } else if (field === 'status') {
          before.status = is as AnchorStatus;
          after.status = was as AnchorStatus;
        } else if (field === 'aliases') {
          before.aliases = [...((is as string[]) ?? [])];
          after.aliases = [...((was as string[]) ?? [])];
        } else {
          before.mergedInto = (is as string | undefined) ?? null;
          after.mergedInto = (was as string | undefined) ?? null;
        }
      }
      if (Object.keys(after).length === 0) continue;
      anchorChanges.push({
        anchorId: ac.anchorId,
        beforeRevision: anchor.revision,
        afterRevision: anchor.revision + 1,
        before,
        after,
      });
    }
    let state: { memories: AutoMemory[] } | null = null;
    try {
      state = snapshot(scope);
    } catch {
      state = null;
    }
    const memoryChanges: MemoryFieldChange[] = [];
    for (const mc of original.memoryChanges) {
      const m = state?.memories.find((x) => x.id === mc.memoryId);
      if (!m) {
        bumpSkipped(skipped, 'missing');
        continue;
      }
      if (m.version !== mc.after.version) {
        bumpSkipped(skipped, 'modified');
        continue;
      }
      // 原变更未升版本（合并只换分类）时撤销也不升版本，避免投递键变化导致原事实重新推送
      const bumped = mc.before.version !== mc.after.version;
      const restoredVersion = bumped ? mc.after.version + 1 : mc.before.version;
      memoryChanges.push({
        memoryId: mc.memoryId,
        anchorId: mc.anchorId,
        before: {
          expiresAt: mc.after.expiresAt,
          policySnapshot: mc.after.policySnapshot,
          version: mc.after.version,
          ...(mc.after.anchorId !== undefined ? { anchorId: mc.after.anchorId } : {}),
          ...(mc.after.anchor !== undefined ? { anchor: mc.after.anchor } : {}),
        },
        after: {
          expiresAt: mc.before.expiresAt,
          policySnapshot: mc.before.policySnapshot as PolicySnapshot | null,
          version: restoredVersion,
          ...(mc.before.anchorId !== undefined ? { anchorId: mc.before.anchorId } : {}),
          ...(mc.before.anchor !== undefined ? { anchor: mc.before.anchor } : {}),
        },
      });
    }
    const manualChanges: ManualMemoryChange[] = [];
    if (original.manualChanges?.length) {
      const records = readMemories(scope);
      for (const mc of original.manualChanges) {
        const rec = records.find((r) => r.id === mc.id);
        if (!rec) {
          bumpSkipped(skipped, 'missing');
          continue;
        }
        if (rec.anchor !== mc.after.anchor) {
          bumpSkipped(skipped, 'modified');
          continue;
        }
        manualChanges.push({ id: mc.id, before: { anchor: mc.after.anchor }, after: { anchor: mc.before.anchor } });
      }
    }
    if (anchorChanges.length === 0 && memoryChanges.length === 0 && manualChanges.length === 0) {
      throw new GovernanceError('UNDO_CONFLICT', '没有可撤销的字段（已被后续修改或对象已不存在）');
    }
    const undoId = 'c_' + randomBytes(8).toString('hex');
    const payloadHash = createHash('sha256').update(JSON.stringify({ undoOf: changeId })).digest('hex');
    const record: AnchorChangeRecord = {
      changeId: undoId,
      at: now,
      actor,
      operation: 'undo',
      targetIds: original.targetIds,
      before: original.after,
      after: original.before,
      affectedCount: anchorChanges.length + memoryChanges.length + manualChanges.length,
      undoable: false,
      undoReason: '撤销操作不可再次撤销',
      requestId,
      status: 'pending',
      payloadHash,
      undoOf: changeId,
      anchorChanges,
      memoryChanges,
      ...(manualChanges.length ? { manualChanges } : {}),
      skipped,
    };
    doc.items.push(record);
    writeChanges(scope, doc);
    let memoriesApplied = false;
    try {
      await applyMemoryChangesAsync(scope, memoryChanges, now, false);
      if (manualChanges.length) await applyManualChangesAsync(scope, manualChanges, false);
      memoriesApplied = true;
      for (const ac of anchorChanges) {
        const anchor = store.anchors.find((a) => a.id === ac.anchorId)!;
        applyAnchorDelta(anchor, ac.after);
        anchor.revision = ac.afterRevision;
        anchor.updatedAt = now;
      }
      writeAnchorStore(scope, store);
    } catch (err) {
      if (!memoriesApplied) {
        doc.items = doc.items.filter((r) => r.changeId !== undoId);
        writeChanges(scope, doc);
      }
      throw err;
    }
    record.status = 'committed';
    original.undoneBy = undoId;
    original.undoable = false;
    original.undoReason = '已撤销';
    writeChanges(scope, doc);
    return {
      ok: true,
      changeId: undoId,
      reversed: true,
      counts: { reverted: record.affectedCount, skipped },
    };
  });
}

/** 恢复未提交的变更（提交标记为 pending 的记录按 after 幂等补写） */
/** 恢复未提交的变更（按记录逐条回放；仅当该条记忆/手动/锚点全部落盘成功才标 committed） */
export async function recoverPendingChanges(scope: string): Promise<void> {
  const doc = readChanges(scope);
  const pending = doc.items.filter((r) => r.status === 'pending');
  if (pending.length === 0) return;
  const store = readAnchorStore(scope);
  let docDirty = false;
  for (const rec of pending) {
    try {
      if (rec.memoryChanges.length > 0) {
        const memChanges = rec.memoryChanges;
        await transaction(scope, (db) => {
          for (const mc of memChanges) {
            const m = db.memories.find((x) => x.id === mc.memoryId);
            if (!m) continue;
            const versionApplied = m.version > mc.after.version || (m.version === mc.after.version && deepEqual(m.expiresAt, mc.after.expiresAt)
              && (mc.after.anchorId === undefined || (m.anchorId ?? null) === mc.after.anchorId));
            if (versionApplied) continue;
            m.expiresAt = mc.after.expiresAt;
            m.policySnapshot = mc.after.policySnapshot ?? undefined;
            if (mc.after.anchorId !== undefined) {
              if (mc.after.anchorId === null) delete m.anchorId;
              else m.anchorId = mc.after.anchorId;
            }
            if (mc.after.anchor !== undefined) m.anchor = mc.after.anchor;
            if (mc.after.anchorId) m.factKey = factKeyOf(mc.after.anchorId, m.condition, m.body);
            m.version = mc.after.version;
            m.updatedAt = Date.now();
          }
        });
      }
      if (rec.manualChanges?.length) await applyManualChangesAsync(scope, rec.manualChanges, false);
      let anchorDirty = false;
      for (const ac of rec.anchorChanges) {
        const anchor = store.anchors.find((a) => a.id === ac.anchorId) ?? ensureEventAnchorRecord(scope, store, ac.anchorId, Date.now());
        if (anchor && anchor.revision < ac.afterRevision) {
          applyAnchorDelta(anchor, ac.after);
          anchor.revision = ac.afterRevision;
          anchor.updatedAt = rec.at;
          anchorDirty = true;
        }
      }
      if (anchorDirty) writeAnchorStore(scope, store);
      // Q62：只有全部步骤成功才标 committed；失败保留 pending 下次再恢复
      rec.status = 'committed';
      docDirty = true;
    } catch {
      // 本条保留 pending，继续处理其余记录
    }
  }
  if (docDirty) writeChanges(scope, doc);
}

/* ════════════════ 待确认复核（确认 / 驳回） ════════════════ */

export interface ReviewMemoryInput {
  targetType?: unknown;
  targetId?: unknown;
  decision?: unknown;
  expectedVersion?: unknown;
  reason?: unknown;
}

export async function reviewMemory(scope: string, input: ReviewMemoryInput, actor = 'local'): Promise<{ ok: true; targetId: string; state: string; expiresAt: number | null }> {
  if (input.targetType === 'proposal') {
    return withScopeWriteLockRetry(scope, ANCHOR_OP, async () => {
      await recoverPendingChanges(scope);
      return reviewProposal(scope, input, actor);
    });
  }
  const targetId = typeof input.targetId === 'string' && input.targetId.trim() ? input.targetId.trim() : '';
  if (!targetId) throw new GovernanceError('ANCHOR_INVALID', '缺少 targetId');
  const decision = input.decision;
  if (decision !== 'confirm' && decision !== 'approve' && decision !== 'reject') {
    throw new GovernanceError('ANCHOR_INVALID', 'decision 只能是 confirm / approve / reject');
  }
  // Q51：记忆确认 / 驳回必须携带乐观锁版本，省略时拒绝而不是静默跳过
  if (typeof input.expectedVersion !== 'number' || !Number.isInteger(input.expectedVersion)) {
    throw new GovernanceError('ANCHOR_INVALID', 'review 记忆操作需要整数 expectedVersion（乐观锁）');
  }
  const expectedVersion: number = input.expectedVersion;
  return withScopeWriteLockRetry(scope, ANCHOR_OP, async () => {
    await recoverPendingChanges(scope);
    let result: { ok: true; targetId: string; state: string; expiresAt: number | null } | undefined;
    await transaction(scope, (db) => {
      const m = db.memories.find((x) => x.id === targetId);
      if (!m) throw new GovernanceError('MEMORY_NOT_FOUND', `记忆不存在：${targetId}`);
      if (expectedVersion !== undefined && m.version !== expectedVersion) {
        throw new GovernanceError('REVISION_CONFLICT', `记忆已被修改（当前 version ${m.version}）`, { currentVersion: m.version });
      }
      const reviewable = m.state === 'review' || (m.state === 'archived' && m.archivedFrom === 'review');
      if (!reviewable) throw new GovernanceError('MEMORY_IMMUTABLE', '只有待确认记忆可以确认或驳回');
      const now = Date.now();
      if (decision === 'reject') {
        m.state = 'disabled';
        m.version += 1;
        m.updatedAt = now;
        result = { ok: true, targetId: m.id, state: m.state, expiresAt: m.expiresAt };
        return;
      }
      if (m.event) {
        const ev = readAllEvents(scope).find((e) => e.id === m.event && e.scope === scope);
        if (!ev) throw new GovernanceError('EVENT_NOT_FOUND', `记忆所属事件不存在：${m.event}`);
        if (isEventClosed(ev) || isEventTerminated(ev)) {
          throw new GovernanceError('EVENT_CLOSED', `事件已关闭，不能确认待确认记忆（#${ev.shortId}）`, { eventId: ev.id });
        }
      }
      const store = readAnchorStore(scope);
      const { policy } = resolvePolicyForMemory(store, m);
      const snapshotPolicy = policySnapshotOf(policy, now, store.defaults.revision);
      m.state = 'active';
      delete m.archivedFrom;
      m.firstEffectiveAt = now;
      m.policySnapshot = snapshotPolicy;
      m.expiresAt = computeExpiresAt(now, policy, m.hardDeadline ?? null);
      m.version += 1;
      m.updatedAt = now;
      result = { ok: true, targetId: m.id, state: m.state, expiresAt: m.expiresAt };
    });
    return result!;
  });
}

/* ════════════════ 待批准建议复核（T03） ════════════════ */

function proposalDecision(input: ReviewMemoryInput): 'approve' | 'reject' {
  const decision = input.decision;
  if (decision === 'reject') return 'reject';
  if (decision === 'approve' || decision === 'confirm') return 'approve';
  throw new GovernanceError('ANCHOR_INVALID', 'decision 只能是 approve / confirm / reject');
}

async function reviewProposal(
  scope: string,
  input: ReviewMemoryInput,
  actor: string,
): Promise<{ ok: true; targetId: string; state: string; expiresAt: number | null }> {
  const targetId = typeof input.targetId === 'string' && input.targetId.trim() ? input.targetId.trim() : '';
  if (!targetId) throw new GovernanceError('ANCHOR_INVALID', '缺少 targetId');
  const decision = proposalDecision(input);
  let result: { ok: true; targetId: string; state: string; expiresAt: number | null } | undefined;
  await transaction(scope, (db) => {
    if (!db.proposals) db.proposals = [];
    const p = db.proposals.find((x) => x.id === targetId);
    if (!p) throw new GovernanceError('ANCHOR_NOT_FOUND', `建议不存在：${targetId}`);
    if (p.status !== 'pending') throw new GovernanceError('MEMORY_IMMUTABLE', `建议已处理（${p.status}）`);
    const now = Date.now();
    const finish = (state: string, expiresAt: number | null = null) => {
      p.status = decision === 'reject' ? 'rejected' : 'approved';
      p.reviewedAt = now;
      p.reviewedBy = actor;
      p.updatedAt = now;
      result = { ok: true, targetId: p.id, state, expiresAt };
    };
    if (decision === 'reject') {
      finish('rejected');
      return;
    }
    const store = readAnchorStore(scope);
    if (p.action === 'new') {
      const anchorId = p.anchorId ?? '';
      if (anchorId.startsWith(EVENT_ANCHOR_PREFIX)) {
        const eventId = anchorId.slice(EVENT_ANCHOR_PREFIX.length);
        const ev = readAllEvents(scope).find((e) => e.id === eventId && e.scope === scope);
        if (!ev) throw new GovernanceError('EVENT_NOT_FOUND', `事件不存在：${eventId}`);
        if (isEventClosed(ev) || isEventTerminated(ev)) {
          throw new GovernanceError('EVENT_CLOSED', `事件已关闭，不能批准写入（#${ev.shortId}）`, { eventId: ev.id });
        }
      } else {
        const anchor = store.anchors.find((a) => a.id === anchorId && a.kind === 'normal');
        if (!anchor) throw new GovernanceError('ANCHOR_NOT_FOUND', `锚点不存在：${anchorId}`);
        if (anchor.status !== 'active') throw new GovernanceError('MEMORY_IMMUTABLE', `锚点「${anchor.name}」已停用，不能批准写入`);
      }
      const condition = p.condition ?? '';
      const body = p.body ?? '';
      const fk = factKeyOf(anchorId, condition, body);
      // Q59：只与已生效或待确认记录去重（待归类不参与吞并）；命中待确认时明确返回 review 并记录原因
      const dup = db.memories.find(
        (m) => m.factKey === fk && (m.state === 'active' || m.state === 'review'),
      );
      if (dup) {
        dup.sourceThreads = [...new Set([...(dup.sourceThreads ?? [dup.thread]), ...p.sourceThreads])];
        dup.updatedAt = now;
        if (dup.state !== 'active') p.reason = `${p.reason || ''}（已并入既有待确认，仍需确认）`;
        finish(dup.state, dup.expiresAt);
        return;
      }
      const { policy: resolved } = resolvePolicyForMemory(store, { anchorId });
      const id = randomUUID();
      const eventId = anchorId.startsWith(EVENT_ANCHOR_PREFIX) ? anchorId.slice(EVENT_ANCHOR_PREFIX.length) : undefined;
      const expiresAt = computeExpiresAt(now, resolved, null);
      db.memories.push({
        id,
        owner: p.owner,
        thread: p.thread,
        turns: p.turns,
        ...(eventId ? { event: eventId } : {}),
        title: p.title ?? '',
        anchor: p.anchor ?? '',
        body,
        condition,
        version: 1,
        created: now,
        updatedAt: now,
        anchorId,
        firstEffectiveAt: now,
        policySnapshot: policySnapshotOf(resolved, now, store.defaults.revision),
        expiresAt,
        state: 'active',
        sourceThreads: [...new Set(p.sourceThreads)],
        factKey: fk,
      });
      finish('active', expiresAt);
      return;
    }
    const target = db.memories.find((m) => m.id === p.targetId);
    if (!target) throw new GovernanceError('MEMORY_NOT_FOUND', `目标记忆不存在：${p.targetId}`);
    if (p.expectedVersion !== undefined && target.version !== p.expectedVersion) {
      throw new GovernanceError('REVISION_CONFLICT', '目标记忆已被修改，请重新审阅', { currentVersion: target.version });
    }
    if (target.state !== 'active') throw new GovernanceError('MEMORY_IMMUTABLE', '目标记忆已非生效状态，不能执行该建议');
    if (p.action === 'merge') {
      const mergedBody = p.mergedBody ?? '';
      if (!mergedBody) throw new GovernanceError('ANCHOR_INVALID', '合并建议缺少 mergedBody');
      target.mergedHistory = [
        ...(target.mergedHistory ?? []),
        {
          at: now,
          proposalId: p.id,
          before: { title: target.title, body: target.body, condition: target.condition },
          sources: [...(target.sourceThreads ?? [target.thread])],
        },
      ];
      if (p.title) target.title = p.title;
      if (p.condition) target.condition = p.condition;
      target.body = mergedBody;
      target.sourceThreads = [...new Set([...(target.sourceThreads ?? [target.thread]), ...p.sourceThreads])];
      target.factKey = factKeyOf(resolveAnchorId(store, target), target.condition, target.body);
      target.version += 1;
      target.updatedAt = now;
      finish('merged', target.expiresAt);
      return;
    }
    if (p.action === 'disable') {
      target.state = 'disabled';
      target.version += 1;
      target.updatedAt = now;
      finish('disabled', target.expiresAt);
      return;
    }
    // conflict：事件锚点允许「待确认」（原事实继续生效、新说法进该事件 review）；
    // 普通锚点禁止 review，批准即新结论直接生效、旧目标 superseded，并按普通锚点策略计算到期时间。
    const anchorId = p.anchorId ?? resolveAnchorId(store, target);
    const isEventTarget = anchorId.startsWith(EVENT_ANCHOR_PREFIX);
    if (!isEventTarget) {
      const normalAnchor = store.anchors.find((a) => a.id === anchorId && a.kind === 'normal');
      if (normalAnchor && normalAnchor.status !== 'active') {
        throw new GovernanceError('MEMORY_IMMUTABLE', `锚点「${normalAnchor.name}」已停用，不能批准写入`);
      }
    } else {
      const eventId = anchorId.slice(EVENT_ANCHOR_PREFIX.length);
      const ev = readAllEvents(scope).find((e) => e.id === eventId && e.scope === scope);
      if (!ev) throw new GovernanceError('EVENT_NOT_FOUND', `事件不存在：${eventId}`);
      if (isEventClosed(ev) || isEventTerminated(ev)) {
        throw new GovernanceError('EVENT_CLOSED', `事件已关闭，不能批准写入（#${ev.shortId}）`, { eventId: ev.id });
      }
    }
    const condition = p.condition ?? '';
    const body = p.body ?? '';
    const fk = factKeyOf(anchorId, condition, body);
    const dup = db.memories.find(
      (m) => m.factKey === fk && m.state !== 'disabled' && m.state !== 'superseded' && m.state !== 'archived',
    );
    if (dup) {
      finish(dup.state, dup.expiresAt);
      return;
    }
    const { policy: resolved } = resolvePolicyForMemory(store, { anchorId });
    const id = randomUUID();
    const eventId = isEventTarget ? anchorId.slice(EVENT_ANCHOR_PREFIX.length) : undefined;
    const normalAnchor = !isEventTarget ? store.anchors.find((a) => a.id === anchorId && a.kind === 'normal') : undefined;
    const newExpiresAt = isEventTarget ? null : computeExpiresAt(now, resolved, null);
    db.memories.push({
      id,
      owner: p.owner,
      thread: p.thread,
      turns: p.turns,
      ...(eventId ? { event: eventId } : {}),
      title: p.title ?? '',
      anchor: normalAnchor?.name ?? p.anchor ?? target.anchor,
      body,
      condition,
      version: 1,
      created: now,
      updatedAt: now,
      anchorId,
      ...(isEventTarget ? {} : { firstEffectiveAt: now, replaces: target.id }),
      policySnapshot: policySnapshotOf(resolved, now, store.defaults.revision),
      expiresAt: newExpiresAt,
      state: isEventTarget ? 'review' : 'active',
      sourceThreads: [...new Set(p.sourceThreads)],
      factKey: fk,
      conflictsWith: target.id,
    });
    if (!isEventTarget) {
      target.state = 'superseded';
      target.version += 1;
      target.updatedAt = now;
    }
    finish(isEventTarget ? 'review' : 'active', newExpiresAt);
  });
  return result!;
}

/* ════════════════ 待归类 → 普通锚点 ════════════════ */

/** 把待归类记忆移到启用的普通锚点：沿用原到期日，不重置 / 不延长，不带入永久授权 */
export async function classifyMemory(
  scope: string,
  memoryId: string,
  anchorId: string,
  expectedVersion?: number,
  actor = 'local',
): Promise<{ ok: true; memoryId: string; anchorId: string; expiresAt: number | null }> {
  if (typeof anchorId !== 'string' || !anchorId || anchorId.startsWith(EVENT_ANCHOR_PREFIX)) {
    throw new GovernanceError('ANCHOR_INVALID', '待归类只能移入启用的普通锚点');
  }
  return withScopeWriteLockRetry(scope, ANCHOR_OP, async () => {
    await recoverPendingChanges(scope);
    let result: { ok: true; memoryId: string; anchorId: string; expiresAt: number | null } | undefined;
    await transaction(scope, (db) => {
      const m = db.memories.find((x) => x.id === memoryId);
      if (!m) throw new GovernanceError('MEMORY_NOT_FOUND', `记忆不存在：${memoryId}`);
      if (m.state !== 'unclassified') throw new GovernanceError('MEMORY_IMMUTABLE', '只有待归类记忆可以归类');
      if (expectedVersion !== undefined && m.version !== expectedVersion) {
        throw new GovernanceError('REVISION_CONFLICT', `记忆已被修改（当前 version ${m.version}）`, { currentVersion: m.version });
      }
      const store = readAnchorStore(scope);
      const anchor = store.anchors.find((a) => a.id === anchorId && a.kind === 'normal' && a.status === 'active');
      if (!anchor) throw new GovernanceError('ANCHOR_NOT_FOUND', '目标普通锚点不存在或已停用');
      const now = Date.now();
      const policy = resolveAnchorPolicy(anchor, store.defaults);
      m.anchorId = anchor.id;
      m.anchor = anchor.name;
      m.policySnapshot = policySnapshotOf(policy, now, store.defaults.revision);
      m.factKey = factKeyOf(anchor.id, m.condition, m.body);
      m.version += 1;
      m.updatedAt = now;
      result = { ok: true, memoryId: m.id, anchorId: anchor.id, expiresAt: m.expiresAt };
    });
    return result!;
  });
}

/* ════════════════ 事件失效（关闭归档） ════════════════ */

/** 事件关闭 / 终止时归档其下 active / review 记忆（重开不自动恢复；已归档项可在重开后人工确认） */
export async function archiveEventMemories(scope: string, eventId: string, now = Date.now()): Promise<number> {
  try {
    const snap = snapshot(scope);
    if (!snap.memories.some((m) => m.event === eventId && (m.state === 'active' || m.state === 'review'))) return 0;
  } catch {
    return 0;
  }
  // 失败向上抛出，由调用方决定如何透出（不再吞错返回 0 造成「0 条」与「失败」不可区分）
  return transaction(scope, (db) => {
    let count = 0;
    for (const m of db.memories) {
      if (m.event !== eventId) continue;
      if (m.state === 'active' || m.state === 'review') {
        m.archivedFrom = m.state;
        m.state = 'archived';
        m.version += 1;
        m.updatedAt = now;
        count += 1;
      }
    }
    return count;
  });
}

/** 给新建 / 确认的自动记忆解析锚点与策略（worker / domain 共用） */
export function resolveNewMemoryPolicy(scope: string, input: { event?: string; anchor: string }): {
  anchorId: string;
  policy: ResolvedPolicy;
  snapshot: PolicySnapshot;
} {
  const store = readAnchorStore(scope);
  const { anchorId, policy } = resolvePolicyForMemory(store, input);
  return { anchorId, policy, snapshot: policySnapshotOf(policy, Date.now(), store.defaults.revision) };
}
