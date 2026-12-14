/**
 * test/code-roots.test.ts —— 统一可读代码根解析（2026-12-02 · 事件 #121）
 *
 * 覆盖"关联知识库进可读根"这条新口径，以及三条不许退化的边界：
 *   ① 关联库只取 `byScope`（2026-12-14 起连单库也无默认目录兜底）；
 *   ② 关联库与既有根同目录 → 只留一个根 + alias；
 *   ③ 超过 MAX_CODE_ROOTS → 截断并计数。
 *
 * 关联边用 `deps.links` 注入，不读真实 prompt-config.json —— 单测不碰用户配置。
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_CODE_ROOTS, resolveCodeRoots } from '../src/lib/code-roots.js';
import type { KiConfig } from '../src/lib/config.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-code-roots-'));
const mainDir = path.join(tmpRoot, 'main-repo');
const linkedDir = path.join(tmpRoot, 'linked-repo');
const memberDir = path.join(tmpRoot, 'member-repo');
const resourceDir = path.join(tmpRoot, 'resource-repo');
for (const dir of [mainDir, linkedDir, memberDir, resourceDir]) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n', 'utf8');
}

/** 触发 `resolveScopeTargets` 需要的视图文件（与真实布局同形） */
fs.writeFileSync(
  path.join(tmpRoot, 'views.json'),
  JSON.stringify({ version: 2, views: { demoView: { members: ['demo', 'member'] } } }),
  'utf8',
);

function makeConfig(): KiConfig {
  return {
    _configPath: path.join(tmpRoot, 'config.yaml'),
    scopes: { demo: {}, member: {}, linked: {} },
    scopeMode: 'permissive',
  } as unknown as KiConfig;
}

/** 关联边注入：`from` → 给定目标，跳过真实配置读取 */
function links(to: string) {
  return { links: (from: string[]) => ({ links: from.length > 0 ? [{ to }] : [] }) };
}

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('事件 #121 · 关联库进可读根', () => {
  it('单库 + 关联库：两个根，关联根 source=linked 且非主根', () => {
    const r = resolveCodeRoots({
      config: makeConfig(),
      scope: 'demo',
      targetDirs: { byScope: { demo: mainDir, linked: linkedDir } },
      deps: links('linked'),
    });
    assert.equal(r.roots.length, 2);
    assert.deepEqual(r.roots.map((x) => x.label), ['demo', 'linked']);
    const linked = r.roots.find((x) => x.label === 'linked');
    assert.equal(linked?.source, 'linked');
    assert.equal(linked?.primary, false);
    assert.equal(r.roots[0]!.primary, true);
    assert.deepEqual(r.skipped, []);
  });

  it('关联库只认 byScope：没配映射就进 skipped，绝不回落 defaultDir', () => {
    const r = resolveCodeRoots({
      config: makeConfig(),
      scope: 'demo',
      // 老配置残留的 defaultDir（已废弃）→ 不允许被任何根借用
      targetDirs: { byScope: { demo: mainDir }, defaultDir: linkedDir } as unknown as AnalysisTargetConfig,
      deps: links('linked'),
    });
    assert.equal(r.roots.length, 1);
    assert.deepEqual(r.skipped, [{ label: 'linked', reason: 'linked-unmapped' }]);
  });

  it('关联库与主根同目录 → 只留一个根，另一个库名进 aliases', () => {
    const r = resolveCodeRoots({
      config: makeConfig(),
      scope: 'demo',
      targetDirs: { byScope: { demo: mainDir, linked: mainDir } },
      deps: links('linked'),
    });
    assert.equal(r.roots.length, 1);
    assert.deepEqual(r.roots[0]!.aliases, ['linked']);
  });

  it('视图会话：成员根 + 关联根共存，defaultDir 仍不参与', () => {
    const r = resolveCodeRoots({
      config: makeConfig(),
      scope: 'demoView',
      targetDirs: {
        byScope: { demo: mainDir, member: memberDir, linked: linkedDir },
        // 老配置残留键：视图成员不得借它
        defaultDir: path.join(tmpRoot, 'never-used'),
      } as unknown as import('../src/lib/chat/prompt-config.js').AnalysisTargetConfig,
      deps: links('linked'),
    });
    assert.deepEqual(r.roots.map((x) => x.label).sort(), ['demo', 'linked', 'member']);
    assert.deepEqual(r.roots.filter((x) => x.source === 'linked').map((x) => x.label), ['linked']);
    assert.deepEqual(r.views, ['demoView']);
  });

  it(`关联根超过 ${MAX_CODE_ROOTS} 个 → 截断并计入 truncated`, () => {
    const dirs: Record<string, string> = { demo: mainDir };
    const targets: string[] = [];
    for (let i = 0; i < MAX_CODE_ROOTS + 2; i += 1) {
      const name = `lk${i}`;
      const dir = path.join(tmpRoot, `lk${i}`);
      fs.mkdirSync(dir, { recursive: true });
      dirs[name] = dir;
      targets.push(name);
    }
    const r = resolveCodeRoots({
      config: makeConfig(),
      scope: 'demo',
      targetDirs: { byScope: dirs },
      deps: {
        links: () => ({ links: targets.map((to) => ({ to })) }),
      },
    });
    // 主根占 1 个位，其余 (MAX - 1) 个关联根可进；targets 比总位多 2 个
    assert.equal(r.roots.length, MAX_CODE_ROOTS);
    assert.equal(r.truncated, targets.length - (MAX_CODE_ROOTS - 1));
    assert.equal(r.truncated, 3);
  });

  it('关联边解析抛错 → 只丢关联根，主根照常可用（不阻断对话）', () => {
    const r = resolveCodeRoots({
      config: makeConfig(),
      scope: 'demo',
      targetDirs: { byScope: { demo: mainDir, linked: linkedDir } },
      deps: {
        links: () => {
          throw new Error('links.json 损坏');
        },
      },
    });
    assert.equal(r.roots.length, 1);
    assert.equal(r.roots[0]!.label, 'demo');
    assert.deepEqual(r.skipped, []);
  });

  it('strict 白名单剔除的成员不进关联解析（不能用关联边绕过治理边界）', () => {
    const r = resolveCodeRoots({
      config: makeConfig(),
      scope: 'demoView',
      targetDirs: { byScope: { demo: mainDir, member: memberDir, ghost: linkedDir } },
      deps: {
        // 只有拿到「生效成员」才会被调用；这里断言收到的就是过白名单后的集合
        links: (effective) => {
          assert.deepEqual([...effective].sort(), ['demo', 'member']);
          return { links: [] };
        },
      },
    });
    assert.deepEqual(r.roots.map((x) => x.label).sort(), ['demo', 'member']);
  });
});

describe('R3 · 关联资源目录进可读根（2026-12-14）', () => {
  const resources = {
    demo: [{ name: 'api-docs', dir: resourceDir }],
  };

  it('资源目录成为独立根：source=resource，带资源名与归属库', () => {
    const r = resolveCodeRoots({
      config: makeConfig(),
      scope: 'demo',
      targetDirs: { byScope: { demo: mainDir, linked: linkedDir } },
      resourcesByScope: resources,
      deps: links('linked'),
    });
    assert.deepEqual(r.roots.map((x) => x.label).sort(), ['api-docs', 'demo', 'linked']);
    const res = r.roots.find((x) => x.source === 'resource')!;
    assert.equal(res.resourceName, 'api-docs');
    assert.equal(res.ownerScope, 'demo');
    assert.equal(res.realRoot, fs.realpathSync(resourceDir));
    assert.equal(res.primary, false);
  });

  it('资源目录与既有根同目录 → 不新增根，只记别名', () => {
    const r = resolveCodeRoots({
      config: makeConfig(),
      scope: 'demo',
      targetDirs: { byScope: { demo: mainDir } },
      resourcesByScope: { demo: [{ name: 'self', dir: mainDir }] },
      deps: links('linked'),
    });
    assert.equal(r.roots.filter((x) => x.realRoot === fs.realpathSync(mainDir)).length, 1);
    const root = r.roots.find((x) => x.realRoot === fs.realpathSync(mainDir))!;
    assert.ok(root.aliases.includes('self'), '同目录资源应作为别名保留（可被 fs_* 当 root 用）');
  });

  it('资源目录不可读 → skipped.unreadable；超上限 → skipped.resource-limit', () => {
    const missing = resolveCodeRoots({
      config: makeConfig(),
      scope: 'demo',
      targetDirs: { byScope: { demo: mainDir, linked: linkedDir } },
      resourcesByScope: { demo: [{ name: 'gone', dir: path.join(tmpRoot, 'nope') }] },
      deps: links('linked'),
    });
    assert.ok(missing.skipped.some((x) => x.label === 'gone' && x.reason === 'unreadable'));

    // 主根 + 关联库已占 2，再塞 5 个资源 → 只剩 3 个额度
    const many = Array.from({ length: 5 }, (_, i) => {
      const dir = path.join(tmpRoot, `res-${i}`);
      fs.mkdirSync(dir, { recursive: true });
      return { name: `res-${i}`, dir };
    });
    const capped = resolveCodeRoots({
      config: makeConfig(),
      scope: 'demo',
      targetDirs: { byScope: { demo: mainDir, linked: linkedDir } },
      resourcesByScope: { demo: many },
      deps: links('linked'),
    });
    assert.equal(capped.roots.length, MAX_CODE_ROOTS);
    assert.equal(capped.skipped.filter((x) => x.reason === 'resource-limit').length, 2);
  });

  it('视图会话：成员库各自的资源取并集', () => {
    const r = resolveCodeRoots({
      config: makeConfig(),
      scope: 'demoView',
      targetDirs: { byScope: { demo: mainDir, member: memberDir } },
      resourcesByScope: {
        demo: [{ name: 'demo-res', dir: resourceDir }],
        member: [{ name: 'member-res', dir: linkedDir }],
      },
    });
    const labels = r.roots.map((x) => x.label).sort();
    assert.deepEqual(labels, ['demo', 'demo-res', 'member', 'member-res']);
  });
});
