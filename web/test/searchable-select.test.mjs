/**
 * searchable-select.test.mjs —— 可搜索单选下拉（SearchableSelect）与记忆锚点搜索契约（2026-12-28）
 *
 * 锁：
 *  ① SearchableSelect 是纯前端过滤的单值 combobox（不收请求、不发请求），选项由调用方传入；
 *  ② 支持完整键盘导航：↑↓ 移动、Enter 选中、Esc 收起（stopPropagation）、Tab 收起，且候选项不进 Tab 序；
 *  ③ 记忆页锚点筛选改用 SearchableSelect（「全部锚点」可搜索，保留「全部」入口常驻）；
 *  ④ TagSelect 退化为 SearchableSelect 的薄包装（下拉交互只有一份实现）。
 *
 * 运行：cd web && node --test test/searchable-select.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf-8');

const select = read('src/components/SearchableSelect.tsx');
const tagSelect = read('src/components/TagSelect.tsx');
const memoryPage = read('src/pages/MemoryPage.tsx');
const kiCss = read('src/styles/ki.css');

describe('① SearchableSelect：纯前端过滤、数据由调用方传入', () => {
  it('组件不发起任何请求（无 fetch / axios / useQuery / useDocList）', () => {
    assert.doesNotMatch(select, /fetch\(|axios|useQuery|useDocList/);
    assert.match(select, /options: readonly SearchableSelectOption\[\]/);
  });

  it('展开时按关键字做不区分大小写的包含匹配，且不把输入写入值', () => {
    assert.match(select, /label\.toLowerCase\(\)\.includes\(keyword\)/);
    assert.match(select, /onChange\(next\)/);
    assert.match(select, /setFilter\(raw|setFilter\(next/);
  });
});

describe('② 键盘导航与关闭语义', () => {
  it('↑↓ / Enter / Esc / Tab 均处理，且 ↑↓ 与 Enter preventDefault', () => {
    assert.match(select, /e\.key === 'ArrowDown' \|\| e\.key === 'ArrowUp'/);
    assert.match(select, /e\.key !== 'Enter'/);
    assert.match(select, /e\.key === 'Escape'/);
    assert.match(select, /e\.key === 'Tab'/);
    assert.match(select, /e\.preventDefault\(\)/);
  });

  it('Esc 收起时 stopPropagation（不连带关闭外层浮层）', () => {
    const escBlock = /if \(e\.key === 'Escape'\) \{[\s\S]{0,300}?\n    \}/.exec(select);
    assert.ok(escBlock, '应存在 Esc 分支');
    assert.ok(escBlock[0].includes('e.stopPropagation()'), 'Esc 必须 stopPropagation');
  });

  it('候选项不进 Tab 序，靠 aria-activedescendant 补偿', () => {
    assert.match(select, /role="combobox"/);
    assert.match(select, /aria-controls=\{listboxId\}/);
    assert.match(select, /aria-activedescendant=\{activeOptionId\}/);
    assert.match(select, /role="listbox"/);
    assert.match(select, /role="option"/);
    assert.match(select, /aria-selected=\{i === safeActiveIndex\}/);
    assert.match(select, /tabIndex=\{-1\}/);
  });

  it('点击外部收起采用 pointerdown 记录 + click 决策（不吞掉后续点击）', () => {
    assert.match(select, /pointerdown/);
    assert.match(select, /document\.addEventListener\('click', onClick, true\)/);
  });
});

describe('③ 记忆页锚点筛选：可搜索、保留全部入口', () => {
  it('锚点筛选改用 SearchableSelect 且保留顶部「全部锚点」', () => {
    assert.match(memoryPage, /<SearchableSelect[\s\S]{0,600}className="mem-anchor-select"/);
    assert.match(memoryPage, /allLabel="全部锚点"/);
    assert.match(memoryPage, /keepAllOption/);
    assert.match(memoryPage, /onChange=\{\(next\) => applyFilter\(\{ anchor: next \}\)\}/);
    assert.doesNotMatch(memoryPage, /<select[\s\S]{0,120}mem-anchor-select/);
  });

  it('锚点选项带数量且按调用方数据渲染', () => {
    assert.match(memoryPage, /options=\{anchors\.map\(\(a\) => \(\{ value: a\.name, label: a\.name, meta: `\(\$\{a\.count\}\)` \}\)\)\}/);
  });

  it('锚点下拉样式钩子与图例字段样式在 ki.css 中存在', () => {
    assert.match(kiCss, /\.ki-combobox__option-meta\s*\{/);
    assert.match(kiCss, /\.ki-combobox__option--cursor\s*\{/);
  });
});

describe('④ TagSelect 复用同一实现', () => {
  it('TagSelect 只做数据读取与 props 透传，不再保留第二套下拉实现', () => {
    assert.match(tagSelect, /import \{ SearchableSelect \} from '\.\/SearchableSelect'/);
    assert.match(tagSelect, /<SearchableSelect/);
    assert.doesNotMatch(tagSelect, /addEventListener/);
    assert.doesNotMatch(tagSelect, /ki-combobox__panel/);
  });
});
