/**
 * B5 · 分析侧多根（REQ-20261201-002 · S-03）
 *
 * 验三件事：
 *   ① `pickAnalysisRoot` 的三态（单根可省 / 多根必填 / 未知根报错）；
 *   ② 单根场景**完全不走新分支**（行为零变化，这是"不破坏既有单根行为"的保证）；
 *   ③ 多根返回值带 `{label}:` 前缀，避免同名文件串台。
 *
 * 运行：`npx jiti test/events/fs-multi-root.test.ts`
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createFsToolEntries,
  pickAnalysisRoot,
  isSensitiveRelPath,
  type AnalysisCodeRoot,
  type FsSandboxContext,
} from '../../src/lib/events/analysis-fs-tools.js';

/** 造两个互不相同的仓库目录，各有一个同名文件（正是"串台"风险场景） */
function makeRepos(): { a: string; b: string; cleanup: () => void } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-multiroot-'));
  const a = path.join(base, 'repo-a');
  const b = path.join(base, 'repo-b');
  for (const [dir, marker] of [[a, 'FROM-A'], [b, 'FROM-B']] as const) {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'same.ts'), `// ${marker}\nexport const x = 1;\n`, 'utf8');
  }
  return { a, b, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

const singleCtx = (root: string): FsSandboxContext => ({ rawRoot: root, realRoot: root, filesRead: new Set() });

function multiCtx(a: string, b: string): FsSandboxContext {
  const roots: AnalysisCodeRoot[] = [
    { label: 'main', realRoot: a, primary: true },
    { label: 'linked', realRoot: b, primary: false },
  ];
  return { rawRoot: a, realRoot: a, filesRead: new Set(), roots };
}

describe('B5 · pickAnalysisRoot 三态', () => {
  it('未传 roots → 退化为单根（label 取目录 basename）', () => {
    const p = pickAnalysisRoot(singleCtx('/tmp/repo-a'), undefined);
    assert.equal(p.ok, true);
    if (p.ok) assert.equal(p.root.realRoot, '/tmp/repo-a');
  });

  it('单根 + 不传 root → 直接用唯一根', () => {
    const p = pickAnalysisRoot(singleCtx('/tmp/x'), undefined);
    assert.equal(p.ok, true);
  });

  it('多根 + 不传 root → ROOT_REQUIRED，并列出可用 label', () => {
    const p = pickAnalysisRoot(multiCtx('/tmp/a', '/tmp/b'), undefined);
    assert.equal(p.ok, false);
    if (!p.ok) {
      assert.equal(p.code, 'ROOT_REQUIRED');
      assert.match(p.error, /main/);
      assert.match(p.error, /linked/);
    }
  });

  it('多根 + 未知 root → UNKNOWN_ROOT', () => {
    const p = pickAnalysisRoot(multiCtx('/tmp/a', '/tmp/b'), 'nope');
    assert.equal(p.ok, false);
    if (!p.ok) assert.equal(p.code, 'UNKNOWN_ROOT');
  });

  it('多根 + 正确 root → 命中该根', () => {
    const p = pickAnalysisRoot(multiCtx('/tmp/a', '/tmp/b'), 'linked');
    assert.equal(p.ok, true);
    if (p.ok) assert.equal(p.root.realRoot, '/tmp/b');
  });
});

describe('B5 · 单根场景行为不变（回归护栏）', () => {
  let repos: ReturnType<typeof makeRepos>;
  let fsRead: ReturnType<typeof createFsToolEntries>[number];

  before(() => {
    repos = makeRepos();
    fsRead = createFsToolEntries(singleCtx(repos.a)).find((e) => e.name === 'fs_read')!;
  });

  after(() => {
    repos.cleanup();
  });

  it('单根时 schema 不含 root 参数（旧形状零变化）', () => {
    const props = Object.keys((fsRead.def.function.parameters as { properties: Record<string, unknown> }).properties);
    assert.ok(!props.includes('root'), '单根不应暴露 root，否则既有的假 LLM 调用会突然失败');
  });

  it('单根时返回 path 不加前缀', async () => {
    const r = await fsRead.run({ path: 'src/same.ts' }) as Record<string, unknown>;
    assert.equal(r.path, 'src/same.ts', '单根不应出现 `label:` 前缀');
    assert.equal(r.root, undefined);
  });

  it('单根时读到的内容来自该根', async () => {
    const r = await fsRead.run({ path: 'src/same.ts' }) as Record<string, unknown>;
    assert.match(String(r.content), /FROM-A/);
  });
});

describe('B5 · 多根场景（含同名文件不串台）', () => {
  let repos: ReturnType<typeof makeRepos>;
  let byName: Map<string, ReturnType<typeof createFsToolEntries>[number]>;

  before(() => {
    repos = makeRepos();
    byName = new Map(createFsToolEntries(multiCtx(repos.a, repos.b)).map((e) => [e.name, e]));
  });

  after(() => {
    repos.cleanup();
  });

  it('多根时 schema 含 root 参数', () => {
    const props = Object.keys((byName.get('fs_read')!.def.function.parameters as { properties: Record<string, unknown> }).properties);
    assert.ok(props.includes('root'));
  });

  it('不传 root → 返回可行动错误（不含 undefined）', async () => {
    const r = await byName.get('fs_read')!.run({ path: 'src/same.ts' }) as Record<string, unknown>;
    assert.equal(r.code, 'ROOT_REQUIRED');
    assert.doesNotMatch(String(r.error), /undefined/);
  });

  it('同名文件按 root 读到各自的内容（不串台）', async () => {
    const ra = await byName.get('fs_read')!.run({ path: 'src/same.ts', root: 'main' }) as Record<string, unknown>;
    const rb = await byName.get('fs_read')!.run({ path: 'src/same.ts', root: 'linked' }) as Record<string, unknown>;
    assert.match(String(ra.content), /FROM-A/);
    assert.match(String(rb.content), /FROM-B/);
    assert.notEqual(ra.content, rb.content);
  });

  it('多根时返回体带 root 标签且 path 加前缀', async () => {
    const r = await byName.get('fs_read')!.run({ path: 'src/same.ts', root: 'linked' }) as Record<string, unknown>;
    assert.equal(r.root, 'linked');
    assert.equal(r.path, 'linked:src/same.ts');
  });

  it('fs_ls 返回的 path 也加前缀', async () => {
    const r = await byName.get('fs_ls')!.run({ path: 'src', root: 'main' }) as Record<string, unknown>;
    // fs_ls 的条目在 `entries` 里（`paths` 是 fs_find 的字段）
    const entriesList = (r.entries ?? []) as Array<{ name: string }>;
    assert.ok(entriesList.length > 0, '应有条目');
    assert.equal(r.path, 'main:src', '目录路径应带前缀');
    assert.equal(r.root, 'main');
  });

  it('fs_find 的 paths 加前缀', async () => {
    const r = await byName.get('fs_find')!.run({ name: 'same.ts', root: 'linked' }) as Record<string, unknown>;
    const paths = (r.paths ?? []) as string[];
    assert.ok(paths.length > 0, '应找到同名文件');
    for (const p of paths) assert.ok(p.startsWith('linked:'), `路径应带前缀：${p}`);
  });

  /**
   * ★ 回归护栏（auto-review 发现的 P0）：模型会把上一步返回的 `label:path` **原样回传**。
   *
   * 若工具不剥前缀，`resolveSafePath` 会把 `main:src/same.ts` 当文件名，报
   * 「路径不存在」——模型很可能反复重试同一写法，白烧轮次。
   * 对话侧早有等价实现（`normalizePathArg`），分析侧此前漏了。
   */
  it('回传带前缀的 path 能正常读取（自动剥前缀并推断 root）', async () => {
    const read = byName.get('fs_read')!;
    const first = await read.run({ path: 'src/same.ts', root: 'linked' }) as Record<string, unknown>;
    const prefixed = String(first.path);
    assert.equal(prefixed, 'linked:src/same.ts');

    // 不传 root，仅回传 path —— 应能据前缀推断出根
    const second = await read.run({ path: prefixed }) as Record<string, unknown>;
    assert.equal(second.code, undefined, `不应报错，实际：${JSON.stringify(second)}`);
    assert.equal(second.root, 'linked');
    assert.match(String(second.content), /FROM-B/);
  });

  it('前缀与显式 root 不一致时，以前缀为准（前缀是工具自己产生的）', async () => {
    const read = byName.get('fs_read')!;
    const r = await read.run({ path: 'linked:src/same.ts', root: 'main' }) as Record<string, unknown>;
    assert.equal(r.root, 'linked', '应据前缀纠正到 linked');
    assert.match(String(r.content), /FROM-B/);
  });

  it('未知前缀不误剥（含冒号的合法文件名不被破坏）', async () => {
    const read = byName.get('fs_read')!;
    // `unknown:x` 不是任何已知根的 label → 原样当路径，必然 NOT_FOUND（而不是被误剥成 x）
    const r = await read.run({ path: 'unknown:x', root: 'main' }) as Record<string, unknown>;
    assert.equal(r.code, 'NOT_FOUND');
  });
});

describe('B5 · 敏感路径拦截（多根后必须生效）', () => {
  it('.env / 私钥 / 凭据目录均被拒', () => {
    for (const p of ['.env', 'config/.env.local', 'id_rsa', 'certs/server.pem', '.ssh/config', 'secrets.json']) {
      assert.equal(isSensitiveRelPath(p), true, `${p} 应被拒`);
    }
  });

  it('公钥与模板不拦（它们不是秘密）', () => {
    for (const p of ['id_rsa.pub', '.env.example', '.env.sample', 'src/index.ts']) {
      assert.equal(isSensitiveRelPath(p), false, `${p} 不应被拒`);
    }
  });

  it('分析侧 ctx 传了 denyPath 后，读 .env 返回 FORBIDDEN_PATH', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-deny-'));
    fs.writeFileSync(path.join(base, '.env'), 'SECRET=1\n', 'utf8');
    const ctx: FsSandboxContext = {
      rawRoot: base, realRoot: base, filesRead: new Set(),
      denyPath: isSensitiveRelPath,
    };
    const fsRead = createFsToolEntries(ctx).find((e) => e.name === 'fs_read')!;
    const r = await fsRead.run({ path: '.env' }) as Record<string, unknown>;
    assert.equal(r.code, 'FORBIDDEN_PATH');
    fs.rmSync(base, { recursive: true, force: true });
  });
});