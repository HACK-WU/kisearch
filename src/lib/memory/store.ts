/**
 * 记忆结构化元数据与变动流水存储（REQ-20261224-004）
 *
 * 落点（scope 数据目录内，随 `ki backup` 快照与删库清理，不污染 KB 组结构）：
 *   `{kbDir}/.memory/memories.json`   记忆元数据（含单条留痕 history，权威源）
 *   `{kbDir}/.memory/activities.json` 记忆域变动流水（新增/变更/删除，倒序，滚动上限）
 *
 * 为什么不用 Group 的 index.json：那是「正文」存储（local KB）；锚点 / 关键词 / 关联 /
 * 稳定 id 是结构化元数据，混进去会破坏通用 Relation 语义并污染分类页统计。
 * 为什么放 `.memory/` 点号目录：`collectMarkdownFiles` 等扫描默认跳过点号目录（同 `.relations` 先例）。
 *
 * 并发：所有读写由调用方（记忆服务）持 `withScopeWriteLock` 串行执行；本层只做原子落盘。
 */

import fs from 'fs';
import path from 'path';
import { getKbDir, validateScope } from '../scope.js';
import { readJson, writeJson } from '../store.js';
import type { MemoryActivity, MemoryRecord } from './model.js';

export const MEMORY_META_DIR = '.memory';
const MEMORIES_FILE = 'memories.json';
const ACTIVITIES_FILE = 'activities.json';

/** 全局变动流水滚动上限（超出丢弃最旧） */
export const MAX_ACTIVITIES = 500;
/** 单条记忆留痕上限（超出丢弃最旧） */
export const MAX_HISTORY_PER_MEMORY = 50;

interface MemoriesFile {
  version: number;
  scope: string;
  records: MemoryRecord[];
  updatedAt?: string;
}

interface ActivitiesFile {
  version: number;
  scope: string;
  items: MemoryActivity[];
  updatedAt?: string;
}

export function getMemoryStoreDir(scope: string): string {
  validateScope(scope);
  return path.join(getKbDir(scope), MEMORY_META_DIR);
}

export function getMemoryStorePath(scope: string): string {
  return path.join(getMemoryStoreDir(scope), MEMORIES_FILE);
}

export function getMemoryActivitiesPath(scope: string): string {
  return path.join(getMemoryStoreDir(scope), ACTIVITIES_FILE);
}

/** 读取全部记忆元数据（按 updatedAt 倒序返回；无文件返回空数组；损坏 fail-loud） */
export function readMemories(scope: string): MemoryRecord[] {
  const file = getMemoryStorePath(scope);
  if (!fs.existsSync(file)) return [];
  const data = readJson<MemoriesFile>(file);
  const list = Array.isArray(data?.records) ? data!.records : [];
  return list
    .filter((r): r is MemoryRecord => !!r && typeof r.id === 'string' && typeof r.title === 'string')
    .map((r) => ({
      ...r,
      // 时间字段兜底：缺字段或非数值时按 0 处理，避免 NaN 比较破坏「按 updatedAt 倒序」保证
      createdAt: Number.isFinite(r.createdAt) ? r.createdAt : 0,
      updatedAt: Number.isFinite(r.updatedAt) ? r.updatedAt : 0,
      keywords: Array.isArray(r.keywords) ? r.keywords : [],
      associations: Array.isArray(r.associations) ? r.associations : [],
      history: Array.isArray(r.history) ? r.history : [],
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function writeMemories(scope: string, records: MemoryRecord[]): void {
  const dir = getMemoryStoreDir(scope);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(getMemoryStorePath(scope), {
    version: 1,
    scope,
    records,
  } as unknown as Record<string, unknown>);
}

export function findMemory(scope: string, id: string): MemoryRecord | null {
  return readMemories(scope).find((r) => r.id === id) ?? null;
}

/** 读取记忆变动流水（倒序） */
export function readMemoryActivities(scope: string): MemoryActivity[] {
  const file = getMemoryActivitiesPath(scope);
  if (!fs.existsSync(file)) return [];
  const data = readJson<ActivitiesFile>(file);
  const list = Array.isArray(data?.items) ? data!.items : [];
  return list.filter((a): a is MemoryActivity => !!a && typeof a.memoryId === 'string')
    .sort((a, b) => b.time - a.time);
}

export function writeMemoryActivities(scope: string, items: MemoryActivity[]): void {
  const dir = getMemoryStoreDir(scope);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(getMemoryActivitiesPath(scope), {
    version: 1,
    scope,
    items: items.slice(0, MAX_ACTIVITIES),
  } as unknown as Record<string, unknown>);
}

/** 追加一条变动流水（调用方已持锁；写前先读保证串行一致） */
export function appendMemoryActivity(scope: string, activity: MemoryActivity): void {
  const items = readMemoryActivities(scope);
  items.unshift(activity);
  writeMemoryActivities(scope, items);
}

/** 从流水派生某条记忆的留痕（倒序，上限 MAX_HISTORY_PER_MEMORY） */
export function historyOf(activities: readonly MemoryActivity[], memoryId: string): MemoryActivity[] {
  return activities.filter((a) => a.memoryId === memoryId).slice(0, MAX_HISTORY_PER_MEMORY);
}
