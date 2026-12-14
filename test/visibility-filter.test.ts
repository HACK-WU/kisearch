/**
 * visibility-filter.test.ts —— 读面隐藏（REQ-20261210-002 · S-02）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/visibility-filter.test.ts
 *
 * 覆盖：
 *   ① `filterVisibleDocList`：缺省只排除人工屏蔽 / blocked 只收显式屏蔽 / all 全量；
 *   ② `ki_group_list` 底层（executeQueryGroup）：屏蔽与不可检索文档都不出现（发现层）；
 *   ③ `ki_get_module_info` 底层（executeGetModuleInfo）：屏蔽文档拒绝读取；
 *   ④ 精确读语义（2026-12-14）：「不可检索」只压发现，按名读正文照常（页面 / 事件分析同源）。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { registerTestScope, cleanupTestConfig } from './test-config.js';
import { initScope, readJson, writeJson } from '../src/lib/store.js';
import { getKbDir, getLocalKbDir } from '../src/lib/scope.js';
import { loadGroupCache, writeGroupCache } from '../src/lib/group-cache.js';
import { filterVisibleDocList } from '../src/lib/visibility-filter.js';
import { executeQueryGroup } from '../src/query-group.js';
import { executeGetModuleInfo, executeGetModuleInfoLocal } from '../src/get-module-info.js';
import { createEvent } from '../src/lib/events/event-service.js';
import type { Relation } from '../src/lib/scoring.js';

const scope = `visibility-filter-test-${Date.now()}`;
const GROUP = '部署运维/旧版';

function seed(name: string, extra: Partial<Relation> = {}): void {
  const rel: Relation = {
    id: `rel_${name.replace(/\W/g, '')}`,
    text: name,
    score: 0,
    useCount: 0,
    lastUsedTime: null,
    isImported: false,
    ...extra,
  };
  const doc = loadGroupCache(scope, GROUP) ?? { version: 1, scope, hot_relations: [], keywords: [], updatedAt: null };
  doc.hot_relations = doc.hot_relations.filter((r) => r.text !== name);
  doc.hot_relations.push(rel);
  writeGroupCache(scope, GROUP, doc);

  const kbPath = getLocalKbDir(scope, GROUP);
  fs.mkdirSync(path.dirname(kbPath), { recursive: true });
  const kb = readJson<Record<string, string>>(kbPath) ?? {};
  kb[name] = `# ${name}\n正文`;
  writeJson(kbPath, kb);
}

const DOCS = [
  { group: GROUP, name: '普通文档' },
  { group: GROUP, name: '屏蔽文档' },
  { group: GROUP, name: '事件显式隐藏文档' },
  { group: GROUP, name: '阶段不可检索文档' },
];

before(async () => {
  registerTestScope(scope);
  initScope(scope);
  seed('普通文档');
  seed('屏蔽文档', { visibilityOverride: 'hidden', blockedAt: Date.now(), blockedReason: '内容已过时' });
  // 事件成员显式 hidden：无 blockedAt —— 属于「阶段/事件不可检索」，不是用户屏蔽
  seed('事件显式隐藏文档', { visibilityOverride: 'hidden', lifecycle: 'event' });
  // 真机同源场景：文档随事件走阶段档位（内置 et_1 首阶段「排查中」= hidden），自身不带任何档位字段
  const ev = await createEvent(scope, { title: '阶段不可检索', typeId: 'et_1' });
  seed('阶段不可检索文档', { lifecycle: 'event', eventId: ev.id });
});

after(() => {
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('① filterVisibleDocList', () => {
  it('缺省只排除人工屏蔽：「不可检索」文档照常出现在页面列表', () => {
    const out = filterVisibleDocList(scope, DOCS);
    assert.deepEqual(out.map((d) => d.name), ['普通文档', '事件显式隐藏文档', '阶段不可检索文档']);
  });

  it('blocked 只收显式屏蔽（事件隐藏不出现）', () => {
    const out = filterVisibleDocList(scope, DOCS, 'blocked');
    assert.deepEqual(out.map((d) => d.name), ['屏蔽文档']);
  });

  it('all 不过滤', () => {
    assert.equal(filterVisibleDocList(scope, DOCS, 'all').length, 4);
  });
});

describe('② ki_group_list 读面', () => {
  it('Group 列表不出现屏蔽与事件隐藏文档', async () => {
    const r = await executeQueryGroup({
      scope,
      groupsParam: GROUP,
      hotCount: 20,
      depth: 4,
      modes: ['full'],
      autoFallback: false,
    });
    assert.equal(r.ok, true, r.ok ? '' : r.error);
    const output = r.ok ? r.output : '';
    assert.ok(output.includes('普通文档'), '普通文档应仍可见');
    assert.equal(output.includes('屏蔽文档'), false, '屏蔽文档不得出现在 Group 列表');
    assert.equal(output.includes('事件显式隐藏文档'), false, '事件 hidden 文档不得出现在 Group 列表');
    assert.equal(output.includes('阶段不可检索文档'), false, '阶段不可检索文档不得出现在 Group 列表');
  });
});

describe('③ ki_get_module_info 读面', () => {
  it('屏蔽文档拒绝读取并给出解除指引', async () => {
    const r = await executeGetModuleInfo({ scope, group: GROUP, relation: '屏蔽文档' });
    assert.equal(r.ok, false);
    const error = r.ok ? '' : r.error;
    assert.ok(error.includes('屏蔽'), `实际错误：${error}`);
    const hint = r.ok ? '' : (r.hint ?? '');
    assert.ok(hint.includes('分类'), `提示应指向分类页解除，实际：${hint}`);
  });

  it('普通文档仍可读', async () => {
    const r = await executeGetModuleInfo({ scope, group: GROUP, relation: '普通文档' });
    assert.equal(r.ok, true, r.ok ? '' : r.error);
  });
});

describe('④ 精确读语义（不可检索只压发现，不压按名读）', () => {
  it('「不可检索」文档：知道 Group + 名称即可读取（页面 / MCP 精确读 / 事件分析同源）', async () => {
    for (const name of ['阶段不可检索文档', '事件显式隐藏文档']) {
      const r = await executeGetModuleInfo({ scope, group: GROUP, relation: name });
      assert.equal(r.ok, true, `${name}：${r.ok ? '' : `${r.error}\n${r.hint ?? ''}`}`);
      if (r.ok) assert.ok(r.content.includes(name), `${name} 正文应原样返回`);
    }
  });

  it('人工屏蔽文档：精确读一律拒绝（只能走分类页管理员入口）', async () => {
    const r = await executeGetModuleInfoLocal({ scope, group: GROUP, relation: '屏蔽文档' }, { noVectorFallback: true });
    assert.equal(r.ok, false);
    assert.ok((r.ok ? '' : r.error).includes('已被屏蔽'));
  });

  it('人工屏蔽文档：管理员入口（includeHidden）可读', async () => {
    const r = await executeGetModuleInfoLocal(
      { scope, group: GROUP, relation: '屏蔽文档' },
      { noVectorFallback: true, includeHidden: true },
    );
    assert.equal(r.ok, true, r.ok ? '' : r.error);
  });
});
