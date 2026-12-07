/**
 * doc-wiki-writeback.test.ts —— 浏览页「回写 Wiki」按钮的内核（2026-12-07）
 *
 * 契约（按用户拍板的三件事）：
 *   A. 单篇覆盖：只写**这一篇**，落盘内容逐字等于 KB 正文
 *   B. **绝不触发 autoBackfill**：wiki 目录为空时点一次只新建这一个文件
 *      —— `writeBackToWiki` 会先把整库历史补齐，按钮语义是"就刷这一篇"，不能复用那条路径
 *   C. 预检只读：exists / diverged 三态正确，且预检本身不产生任何文件
 *   D. fail-loud：未配置 → WIKI_NOT_CONFIGURED；文档不存在 → DOC_NOT_FOUND；
 *      草稿未收口 → DOC_EDIT_IN_PROGRESS；enabled=false → WIKI_NOT_CONFIGURED
 *   E. 根组 `__root__` 落到 wiki 根目录（不套一层 `__root__/`）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/doc-wiki-writeback.test.ts
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { useTempHome } from './isolate-home.js';
import { registerTestScope, cleanupTestConfig, testConfigPath } from './test-config.js';
import { resetConfigCache } from '../src/lib/config.js';
import { getRelationsCachePath, getLocalKbDir } from '../src/lib/scope.js';
import { precheckDocWikiWriteback, writebackDocToWiki } from '../src/lib/doc-wiki-writeback.js';

const tempHome = useTempHome('ki-wb-btn-');
const tmpHome = tempHome.home;

const scope = `wb-btn-${Date.now()}`;
const wikiDir = path.join(tmpHome, 'wiki');

/** 覆盖测试配置：写 scopes.<scope>.wikiSync */
function setWikiSync(cfg: { enabled?: boolean; sourceDir?: string } | null): void {
  const base = JSON.parse(fs.readFileSync(testConfigPath, 'utf-8'));
  if (cfg === null) delete base.scopes[scope];
  else base.scopes[scope] = { ...(base.scopes[scope] ?? {}), wikiSync: cfg };
  fs.writeFileSync(testConfigPath, JSON.stringify(base), 'utf-8');
  resetConfigCache();
}

/**
 * 手工构造 KB 数据（relations-cache + local KB）。
 *
 * 不走 sync-relation：本用例只验「读 KB → 写文件」这一段，经写入内核会顺带
 * 触发 wiki 写回与向量链路，把被测行为搅在一起。
 */
function seedKb(docs: Array<{ group: string; relation: string; content: string }>): void {
  const cachePath = getRelationsCachePath(scope);
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  const groups: Record<string, { hot_relations: Array<{ text: string; score: number }>; keywords: string[] }> = {};
  for (const doc of docs) {
    groups[doc.group] ??= { hot_relations: [], keywords: [] };
    groups[doc.group].hot_relations.push({ text: doc.relation, score: 1 });
    const kbFile = getLocalKbDir(scope, doc.group); // 返回的是 index.json 的**文件**路径
    fs.mkdirSync(path.dirname(kbFile), { recursive: true });
    const kb = fs.existsSync(kbFile)
      ? JSON.parse(fs.readFileSync(kbFile, 'utf-8')) as Record<string, string>
      : {};
    kb[doc.relation] = doc.content;
    fs.writeFileSync(kbFile, JSON.stringify(kb), 'utf-8');
  }
  fs.writeFileSync(cachePath, JSON.stringify({ groups }), 'utf-8');
}

function clearWikiDir(): void {
  fs.rmSync(wikiDir, { recursive: true, force: true });
  fs.mkdirSync(wikiDir, { recursive: true });
}

before(() => {
  registerTestScope(scope);
  fs.mkdirSync(wikiDir, { recursive: true });
});

after(() => {
  tempHome.restore();
  cleanupTestConfig();
});

beforeEach(() => {
  setWikiSync(null);
  clearWikiDir();
});

describe('A. 单篇覆盖写', () => {
  it('落盘内容逐字等于 KB 正文；预检给出的路径与执行落点一致', () => {
    setWikiSync({ sourceDir: wikiDir });
    const content = '# 标题\n\n第一段\n第二段\n';
    seedKb([{ group: 'docs', relation: 'api-design', content }]);

    const pre = precheckDocWikiWriteback({ scope, group: 'docs', relation: 'api-design' });
    assert.equal(pre.exists, false, '首次预检：文件还不存在');
    assert.equal(pre.diverged, false, '不存在时不算 diverged');
    assert.equal(pre.kbBytes, Buffer.byteLength(content, 'utf-8'));

    const result = writebackDocToWiki({ scope, group: 'docs', relation: 'api-design' });
    assert.equal(result.written, true);
    // 预检与执行必须同源，否则用户看到的路径与真实落点会不一致
    assert.equal(result.file, pre.file);
    assert.equal(fs.readFileSync(result.file, 'utf-8'), content);
  });

  it('文件已存在 → 覆盖（旧内容被丢弃），不是跳过', () => {
    setWikiSync({ sourceDir: wikiDir });
    seedKb([{ group: 'docs', relation: 'x', content: '新内容\n' }]);
    const target = path.join(wikiDir, 'docs', 'x.md');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '旧内容（wiki 侧手写）\n', 'utf-8');

    const pre = precheckDocWikiWriteback({ scope, group: 'docs', relation: 'x' });
    assert.equal(pre.exists, true);
    assert.equal(pre.diverged, true, '有差异必须如实报');

    writebackDocToWiki({ scope, group: 'docs', relation: 'x' });
    assert.equal(fs.readFileSync(target, 'utf-8'), '新内容\n');
  });

  it('内容已一致 → diverged=false 但仍写（幂等，不产生副作用）', () => {
    setWikiSync({ sourceDir: wikiDir });
    seedKb([{ group: 'docs', relation: 'same', content: '一样的\n' }]);
    const target = path.join(wikiDir, 'docs', 'same.md');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '一样的\n', 'utf-8');

    const pre = precheckDocWikiWriteback({ scope, group: 'docs', relation: 'same' });
    assert.equal(pre.exists, true);
    assert.equal(pre.diverged, false);

    writebackDocToWiki({ scope, group: 'docs', relation: 'same' });
    assert.equal(fs.readFileSync(target, 'utf-8'), '一样的\n');
  });
});

describe('B. 绝不触发 autoBackfill（本功能的核心约束）', () => {
  it('wiki 目录为空 + 库里有 3 篇 → 只写当前这一篇', () => {
    setWikiSync({ sourceDir: wikiDir });
    seedKb([
      { group: 'docs', relation: 'one', content: '1\n' },
      { group: 'docs', relation: 'two', content: '2\n' },
      { group: 'guide', relation: 'three', content: '3\n' },
    ]);

    writebackDocToWiki({ scope, group: 'docs', relation: 'one' });

    // 只应出现 docs/one.md —— 若误用 writeBackToWiki，这里会多出 two / three
    const produced: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else produced.push(path.relative(wikiDir, full));
      }
    };
    walk(wikiDir);
    assert.deepEqual(produced, [path.join('docs', 'one.md')],
      '点一次只能写这一篇；多出文件说明 autoBackfill 被触发了');
  });
});

describe('C. 预检只读', () => {
  it('预检不创建任何文件、也不改已有文件', () => {
    setWikiSync({ sourceDir: wikiDir });
    const content = '正文\n';
    seedKb([{ group: 'docs', relation: 'pre', content }]);

    const pre = precheckDocWikiWriteback({ scope, group: 'docs', relation: 'pre' });
    assert.equal(fs.existsSync(pre.file), false, '预检不得创建文件');
    assert.deepEqual(fs.readdirSync(wikiDir), [], 'wiki 目录应保持为空');
  });

  it('文件存在但读不动 → diverged 为 null（不得谎报"已一致"）', () => {
    setWikiSync({ sourceDir: wikiDir });
    seedKb([{ group: 'docs', relation: 'unreadable', content: '正文\n' }]);
    const target = path.join(wikiDir, 'docs', 'unreadable.md');
    fs.mkdirSync(target, { recursive: true }); // 目录冒充文件：readFileSync 必失败（EISDIR）
    const pre = precheckDocWikiWriteback({ scope, group: 'docs', relation: 'unreadable' });
    assert.equal(pre.exists, true);
    assert.equal(pre.diverged, null,
      '读不动必须如实返回 null —— 折叠成 false 会让弹窗显示"与 KB 一致"，是假承诺');
  });
});

describe('D. fail-loud', () => {
  it('未配置 wikiSync → WIKI_NOT_CONFIGURED（409）', () => {
    seedKb([{ group: 'docs', relation: 'nc', content: 'x\n' }]);
    assert.throws(
      () => precheckDocWikiWriteback({ scope, group: 'docs', relation: 'nc' }),
      (err: any) => err.status === 409 && err.code === 'WIKI_NOT_CONFIGURED',
    );
  });

  it('wikiSync.enabled=false → WIKI_NOT_CONFIGURED（显式关闭也算不可用）', () => {
    setWikiSync({ enabled: false, sourceDir: wikiDir });
    seedKb([{ group: 'docs', relation: 'off', content: 'x\n' }]);
    assert.throws(
      () => writebackDocToWiki({ scope, group: 'docs', relation: 'off' }),
      (err: any) => err.status === 409 && err.code === 'WIKI_NOT_CONFIGURED',
    );
  });

  it('文档不存在 → DOC_NOT_FOUND（404）', () => {
    setWikiSync({ sourceDir: wikiDir });
    seedKb([{ group: 'docs', relation: 'exists', content: 'x\n' }]);
    assert.throws(
      () => writebackDocToWiki({ scope, group: 'docs', relation: 'nope' }),
      (err: any) => err.status === 404 && err.code === 'DOC_NOT_FOUND',
    );
  });

  it('relation 含路径分隔符 → DOC_ID_INVALID（400，不许拼出畸形路径）', () => {
    setWikiSync({ sourceDir: wikiDir });
    seedKb([{ group: 'docs', relation: 'ok', content: 'x\n' }]);
    assert.throws(
      () => writebackDocToWiki({ scope, group: 'docs', relation: 'a/b' }),
      (err: any) => err.status === 400 && err.code === 'DOC_ID_INVALID',
    );
  });
});

describe('E. 根组与层级', () => {
  it('根组 __root__ 落到 wiki 根目录（不套一层 __root__/）', () => {
    setWikiSync({ sourceDir: wikiDir });
    seedKb([{ group: '__root__', relation: 'loose', content: '根散文件\n' }]);

    const result = writebackDocToWiki({ scope, group: '__root__', relation: 'loose' });
    assert.equal(result.file, path.join(wikiDir, 'loose.md'));
    assert.equal(fs.readFileSync(result.file, 'utf-8'), '根散文件\n');
  });

  it('多级 Group 拼出对应子目录', () => {
    setWikiSync({ sourceDir: wikiDir });
    seedKb([{ group: 'guide/intro', relation: 'deep', content: 'x\n' }]);

    const result = writebackDocToWiki({ scope, group: 'guide/intro', relation: 'deep' });
    assert.equal(result.file, path.join(wikiDir, 'guide', 'intro', 'deep.md'));
  });
});
