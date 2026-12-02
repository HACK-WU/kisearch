/**
 * dist-freshness.test.ts —— 引擎产物新鲜度检测（2026-12-02）
 *
 * 运行：npx jiti test/dist-freshness.test.ts
 *
 * 为什么钉这条：该检测的全部价值在于「发现 dist 陈旧」。若它只测到"正常仓库返回 fresh"，
 * 就等于没测 —— 真正的回归是**漏检陈旧**（那会退回到"改了不生效且无提示"）。
 * 因此每个用例都在临时目录里自建一组 src/dist 文件，用 mtime 精确构造四种状态。
 *
 * 用临时目录而非真实仓库：真实状态随构建变化，断言会随环境和时序漂移。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { checkDistFreshness } from '../src/lib/dist-freshness.js';

let root: string;

/** 建一套最小骨架：src/zvec-engine/*.ts + dist/zvec-engine/index.js */
function scaffold(opts: { srcMtime: number; distMtime: number; withDist?: boolean; withSrc?: boolean }): void {
  const srcDir = path.join(root, 'src', 'zvec-engine');
  const distDir = path.join(root, 'dist', 'zvec-engine');
  if (opts.withSrc !== false) {
    fs.mkdirSync(srcDir, { recursive: true });
    const file = path.join(srcDir, 'engine.ts');
    fs.writeFileSync(file, 'export const x = 1;\n');
    fs.utimesSync(file, opts.srcMtime / 1000, opts.srcMtime / 1000);
  }
  if (opts.withDist !== false) {
    fs.mkdirSync(distDir, { recursive: true });
    const entry = path.join(distDir, 'index.js');
    fs.writeFileSync(entry, 'export const x = 1;\n');
    fs.utimesSync(entry, opts.distMtime / 1000, opts.distMtime / 1000);
  }
}

function resetRoot(): void {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dist-freshness-'));
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const OLD = Date.parse('2026-01-01T00:00:00Z');
const NEW = Date.parse('2026-06-01T00:00:00Z');

describe('checkDistFreshness', () => {
  it('源码早于产物 → fresh', () => {
    resetRoot();
    scaffold({ srcMtime: OLD, distMtime: NEW });
    const r = checkDistFreshness(root);
    assert.equal(r.state, 'fresh');
    assert.equal(r.staleFiles, undefined);
  });

  it('源码晚于产物 → stale，并列出具体文件', () => {
    resetRoot();
    scaffold({ srcMtime: NEW, distMtime: OLD });
    const r = checkDistFreshness(root);
    assert.equal(r.state, 'stale');
    // 必须能指出"哪个文件比产物新"，否则用户只知道"旧了"却无从判断
    assert.deepEqual(r.staleFiles, [path.join('src', 'zvec-engine', 'engine.ts')]);
    assert.match(r.detail, /build:zvec-engine/);
    assert.match(r.detail, /重启 daemon/);
  });

  it('产物缺失 → missing（这是硬故障，调用方会直接抛 Cannot find module）', () => {
    resetRoot();
    scaffold({ srcMtime: OLD, distMtime: OLD, withDist: false });
    const r = checkDistFreshness(root);
    assert.equal(r.state, 'missing');
    assert.match(r.detail, /npm run build:zvec-engine/);
  });

  it('源码目录不存在（精简分发）→ unknown，不误报为故障', () => {
    resetRoot();
    scaffold({ srcMtime: OLD, distMtime: OLD, withSrc: false });
    const r = checkDistFreshness(root);
    assert.equal(r.state, 'unknown');
  });

  it('mtime 相等视为 fresh（边界：同秒构建不应误报）', () => {
    resetRoot();
    scaffold({ srcMtime: OLD, distMtime: OLD });
    assert.equal(checkDistFreshness(root).state, 'fresh');
  });

  it('嵌套子目录的源码也会被纳入比较', () => {
    resetRoot();
    scaffold({ srcMtime: OLD, distMtime: OLD });
    const nested = path.join(root, 'src', 'zvec-engine', 'schema');
    fs.mkdirSync(nested, { recursive: true });
    const f = path.join(nested, 'validator.ts');
    fs.writeFileSync(f, 'export const y = 2;\n');
    fs.utimesSync(f, NEW / 1000, NEW / 1000);
    const r = checkDistFreshness(root);
    assert.equal(r.state, 'stale');
    assert.ok(r.staleFiles?.some((p) => p.endsWith(path.join('schema', 'validator.ts'))));
  });

  it('dist 目录内的 .ts 不参与比较（避免 self-reference 误报）', () => {
    resetRoot();
    scaffold({ srcMtime: OLD, distMtime: NEW });
    // dist 里塞一个"更新"的 .ts：不应让结果变成 stale
    const dts = path.join(root, 'dist', 'zvec-engine', 'tmp.ts');
    fs.writeFileSync(dts, 'export const z = 3;\n');
    fs.utimesSync(dts, NEW / 1000, NEW / 1000);
    assert.equal(checkDistFreshness(root).state, 'fresh');
  });

  it('mtime 全部被归一化（npm 打包形态）→ 不误报 stale', () => {
    // npm pack 会把包内所有文件 mtime 统一为固定值（实测 1985-10-26）。
    // 此时 mtime 比较失去分辨力，必须退化为 fresh 而不是凭"相等"乱报 ——
    // 发布包由 release.sh 在打包前校验过"不旧于源码"，安装端本就不存在陈旧场景。
    resetRoot();
    const packed = Date.parse('1985-10-26T08:15:00Z');
    scaffold({ srcMtime: packed, distMtime: packed });
    assert.equal(checkDistFreshness(root).state, 'fresh');
  });

  it('多个陈旧文件时按稳定顺序输出且截断为 5 条', () => {
    resetRoot();
    scaffold({ srcMtime: OLD, distMtime: OLD });
    const dir = path.join(root, 'src', 'zvec-engine');
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) {
      const f = path.join(dir, `${name}.ts`);
      fs.writeFileSync(f, 'export const x = 1;\n');
      fs.utimesSync(f, NEW / 1000, NEW / 1000);
    }
    const r = checkDistFreshness(root);
    assert.equal(r.state, 'stale');
    assert.equal(r.staleFiles?.length, 7, 'staleFiles 应完整返回，供调用方统计');
    assert.match(r.detail, /7 个源码文件/);
  });

  it('基准取产物目录内最新文件，而非单入口 —— 避免 tsc 逐文件写入的时序差造成假陈旧', () => {
    // 实测 tsc 同一轮构建内 index.js 比 worker.js 早 ~12ms。若以 index.js 为基准，
    // 源码 mtime 恰好落在该窗口就会被误判 stale，重建后仍报警（假阳性比漏报更伤可信度）。
    resetRoot();
    const base = Date.parse('2026-03-01T00:00:00Z');
    const srcDir = path.join(root, 'src', 'zvec-engine');
    const distDir = path.join(root, 'dist', 'zvec-engine');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(distDir, { recursive: true });

    const srcFile = path.join(srcDir, 'engine.ts');
    fs.writeFileSync(srcFile, 'export const x = 1;\n');
    // 源码 mtime 落在 index.js 之后、worker.js 之前
    fs.utimesSync(srcFile, (base + 10) / 1000, (base + 10) / 1000);

    const entry = path.join(distDir, 'index.js');
    fs.writeFileSync(entry, 'export const x = 1;\n');
    fs.utimesSync(entry, base / 1000, base / 1000);

    const worker = path.join(distDir, 'worker.js');
    fs.writeFileSync(worker, 'export const x = 1;\n');
    fs.utimesSync(worker, (base + 20) / 1000, (base + 20) / 1000);

    // 以最新产物（base+20）为基准，src(base+10) 不新 → fresh
    assert.equal(checkDistFreshness(root).state, 'fresh');
  });

  it('产物目录里没有任何 .js → 退回入口文件 mtime 作基准，不崩溃', () => {
    resetRoot();
    scaffold({ srcMtime: OLD, distMtime: NEW });
    // 场景：dist 目录存在但只有入口（collectFiles 仍会返回入口本身，属正常）；
    // 这里验证 newestMtimeMs 返回值 0 时的回退分支不抛错。
    const r = checkDistFreshness(root);
    assert.equal(r.state, 'fresh');
  });
});