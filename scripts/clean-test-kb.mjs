#!/usr/bin/env node
/**
 * clean-test-kb.mjs —— 清理单测在仓库根 `kb/` 留下的 scope 沙箱目录
 *
 * 背景：`test/test-config.ts` 把 `dataDir` 指向 `PROJECT_ROOT/kb`，每个随机 scope
 * 都会落一个目录；历史上只有部分用例自己 rm，长期攒出数千个目录（实测 4375 个 / 175MB）。
 * 2026-11-18 起 `cleanupTestConfig()` 会按 scope 自动清理，本脚本用于**回收存量**与事后兜底。
 *
 * 用法：
 *   node scripts/clean-test-kb.mjs              # 只列清单（默认 dry-run）
 *   node scripts/clean-test-kb.mjs --yes        # 真删
 *   node scripts/clean-test-kb.mjs --yes --keep kisearch-memory,default
 *
 * 安全边界：
 *   · 只处理 `PROJECT_ROOT/kb/` 的**直接子目录**；
 *   · 真实库在 `CodeWikiHub/kb/` 或 `~/.ki/kb/`，不在本脚本范围内；
 *   · `--keep` 里的名字永不删除（默认 kisearch-memory / default）。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const KB_ROOT = path.join(ROOT, 'kb');
const argv = process.argv.slice(2);
const YES = argv.includes('--yes');
const keepArg = (() => {
  const i = argv.indexOf('--keep');
  return i >= 0 && argv[i + 1] ? argv[i + 1] : 'kisearch-memory,default';
})();
const KEEP = new Set(keepArg.split(',').map((s) => s.trim()).filter(Boolean));

if (!fs.existsSync(KB_ROOT)) {
  console.log(`[clean-test-kb] 没有 ${KB_ROOT}，无需清理`);
  process.exit(0);
}

const entries = fs.readdirSync(KB_ROOT, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !KEEP.has(d.name))
  .map((d) => d.name);

if (entries.length === 0) {
  console.log(`[clean-test-kb] ${KB_ROOT} 下没有可清理的 scope 目录`);
  process.exit(0);
}

/** 前 8 类前缀计数，便于一眼看出是哪些用例留下的 */
const byPrefix = new Map();
for (const name of entries) {
  const prefix = name.replace(/-\d{10,}.*$/, '') || name;
  byPrefix.set(prefix, (byPrefix.get(prefix) ?? 0) + 1);
}
const top = [...byPrefix.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);

console.log(`[clean-test-kb] ${KB_ROOT}`);
console.log(`  待清理 scope 目录: ${entries.length}`);
console.log(`  前 8 类: ${top.map(([p, n]) => `${p}=${n}`).join('  ')}`);
console.log(`  保留: ${[...KEEP].join(', ')}`);

if (!YES) {
  console.log('\n  这是 dry-run（未删除）。确认无误后加 --yes 执行：');
  console.log('    node scripts/clean-test-kb.mjs --yes');
  console.log(`  示例目录: ${entries.slice(0, 5).join(', ')}${entries.length > 5 ? ' …' : ''}`);
  process.exit(0);
}

let removed = 0;
let failed = 0;
for (const name of entries) {
  try {
    fs.rmSync(path.join(KB_ROOT, name), { recursive: true, force: true });
    removed += 1;
  } catch (err) {
    failed += 1;
    if (failed <= 3) console.warn(`  删除失败 ${name}: ${err?.message ?? String(err)}`);
  }
}
console.log(`\n[clean-test-kb] 已删除 ${removed} 个目录${failed > 0 ? `，失败 ${failed} 个` : ''}`);
