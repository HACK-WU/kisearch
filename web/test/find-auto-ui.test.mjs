/**
 * find-auto-ui.test.mjs —— 新建事件自动查找的前端表达（#140 · B1 + G1）
 *
 * web 单测不渲染 React（无 jsdom），按仓库既有做法做**源码契约断言**：
 *   ① B1：payload 的 autoAdded 键必须驱动「已加入」标记、勾选禁用、默认勾选剔除；
 *   ② G1：/events/running 的 findIds 必须接进行浮标「查找中」，且计入行高亮。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(webRoot, '..');
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf-8');
const readBack = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf-8');

const panel = read('src/components/governance/FindRefPanel.tsx');
const page = read('src/pages/EventsPage.tsx');
const api = read('src/api/governanceApi.ts');
const contract = read('src/api/governanceContract.ts');
const backContract = readBack('src/lib/governance-contract.ts');
const backHttp = readBack('src/lib/governance-http.ts');

describe('① B1：已加入候选的标记与勾选剔除', () => {
  it('契约两侧都有 autoAdded（后端 DTO + 前端副本），终态由 find-service 回写', () => {
    assert.match(backContract, /autoAdded\?: string\[\]/);
    assert.match(contract, /autoAdded\?: string\[\]/);
    assert.match(readBack('src/lib/events/find-service.ts'), /autoAdded: autoAddedKeys/, '后端终态 payload 必须回写');
  });

  it('面板：autoAdded 命中行标「已加入」且勾选禁用', () => {
    assert.match(panel, /autoAddedSet/, '须有键集合（避免每次渲染重建 Set）');
    // 2026-12-14：「不可检索」不再禁用勾选（按名仍可读），只有已自动加入的行才禁用
    assert.match(panel, /disabled=\{autoAdded\}/, '已加入行不得再勾选');
    assert.match(panel, /checked=\{checked \|\| autoAdded\}/, '已加入行显示为已完成态');
    assert.match(panel, /已加入 · /, '行上有「已加入」标记');
  });

  it('defaultPicked 剔除已自动加入的候选（deep 全勾也不含它们）', () => {
    assert.match(panel, /function defaultPicked\(cands: RefCandidate\[\], autoAdded\?: string\[\]\)/);
    assert.match(panel, /cands\.filter\(\(c\) => !done\.has\(keyOf\(c\)\)\)/);
    // applyView 必须把 result.autoAdded 传进去
    assert.match(panel, /defaultPicked\(r\.candidates, r\.autoAdded\)/);
  });

  it('底栏说明在自动加入场景换成「已自动加入」口径', () => {
    assert.match(panel, /已自动加入参考文档/);
  });
});

describe('② G1：列表行「查找中」浮标', () => {
  it('后端 /events/running 带 findIds，数据源是进程内活动集合', () => {
    assert.match(backHttp, /findIds = targets\.members\.flatMap\(\(member\) => listActiveFindIds\(member\)\)/);
    assert.match(readBack('src/lib/events/find-service.ts'), /export function listActiveFindIds/);
  });

  it('前端 API 类型 + 轮询消费 + 行浮标接线', () => {
    assert.match(api, /findIds\?: string\[\]/);
    assert.match(page, /setFindBadgeIds\(new Set\(res\.findIds \?\? \[\]\)\)/);
    assert.match(page, /findBadgeIds\.has\(event\.id\)/);
    assert.match(page, />\s*查找中\s*</);
    // 行高亮条件必须计入（与沉淀中同族）
    assert.match(page, /sinkIds\.has\(event\.id\) \|\| findBadgeIds\.has\(event\.id\)/);
  });

  it('浮标分支存在且带说明 title（顺序由渲染分支位置决定，不做脆弱的字符串位置断言）', () => {
    assert.match(page, /新建事件后自动触发，完成后会自动加入参考文档/, '「查找中」title 说明来源与后果');
  });
});
