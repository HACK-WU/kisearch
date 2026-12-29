/**
 * event-archive-batch-ui.test.mjs —— 事件归档 / 多选批量 / 类型级自动归档 UI（REQ-20261228-002）
 *
 * 源码契约断言（无 jsdom，沿用仓库做法）：
 *   ① 状态筛选扩「已归档」；页头计数含已归档；
 *   ② 列表行有复选框（批量勾选，stopPropagation 不触发行选中），未读/置顶/已归档徽标；
 *   ③ 批量条：全选 / 批量归档 / 批量关闭 / 批量删除 / 取消；已归档视图下为「取消归档」；
 *   ④ 批量删除弹窗 BatchDeletePlanDialog（dryRun 汇总 + 跳过原因 + 确认按钮）；
 *   ⑤ 详情概要卡「归档 / 取消归档」按钮（aria-pressed、仅 closed 可用、已归档胶囊）；
 *   ⑥ 类型页「关闭后自动归档」设置（1~365 校验、留空=关闭、PATCH archiveAfterDays）；
 *   ⑦ API 层：setEventArchived / runEventBatch / previewEventBatchDelete / archiveAfterDays。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf-8');

const page = read('src/pages/EventsPage.tsx');
const card = read('src/components/governance/event-detail/EventSummaryCard.tsx');
const cardTypes = read('src/components/governance/event-detail/types.ts');
const api = read('src/api/governanceApi.ts');
const contract = read('src/api/governanceContract.ts');
const css = read('src/styles/governance.css');
const dialog = read('src/components/governance/BatchDeletePlanDialog.tsx');

describe('① 状态筛选与计数', () => {
  it('Status 联合作含 archived；下拉有「已归档」', () => {
    assert.match(page, /type Status = 'open' \| 'closed' \| 'all' \| 'marked' \| 'archived';/);
    assert.match(page, /value: 'archived', label: '已归档'/);
    assert.match(page, /status === 'archived' \? '已归档' : '全部'/);
  });

  it('页头计数展示已归档（旧 daemon 不返回时省略）', () => {
    assert.match(page, /typeof counts\.archived === 'number' \? ` · 已归档 \$\{counts\.archived\}`/);
  });

  it('行内渲染已归档徽标', () => {
    assert.match(page, /event\.archivedAt !== null && event\.archivedAt !== undefined/);
    assert.match(page, /已归档：默认列表不显示/);
  });
});

describe('② 列表多选（默认隐藏，点「批量操作」才显示）', () => {
  it('工具条有「批量操作」开关按钮（aria-pressed；再点变「退出批量」）', () => {
    assert.match(page, /className=\{`gov-btn gov-btn--ghost gov-btn--sm gov-pane__batch-toggle\$\{batchMode \? ' is-active' : ''\}`\}/);
    assert.match(page, /aria-pressed=\{batchMode\}/);
    assert.match(page, /\{batchMode \? '退出批量' : '批量操作'\}/);
    assert.match(page, /onClick=\{\(\) => \{\s*if \(batchMode\) exitBatchMode\(\);\s*else setBatchMode\(true\);/);
  });

  it('checkbox 仅在 batchMode 下渲染；点「取消」/动作完成后退出批量并清勾选', () => {
    assert.match(page, /const \[batchMode, setBatchMode\] = useState\(false\);/);
    assert.match(page, /\{batchMode \? \(\s*<input\s*type="checkbox"\s*className="gov-ev__check"/);
    assert.match(page, /const exitBatchMode = useCallback\(\(\): void => \{\s*setBatchMode\(false\);\s*setSelectedKeys\(new Set\(\)\);\s*\}, \[\]\);/);
    assert.match(page, /onClick=\{exitBatchMode\}/);
  });

  it('行首复选框，点击不触发行选中', () => {
    assert.match(page, /className="gov-ev__check"/);
    assert.match(page, /aria-label=\{`选择事件 #\$\{event\.shortId\} \$\{event\.title\}`\}/);
    assert.match(page, /onClick=\{\(e\) => e\.stopPropagation\(\)\}/);
    assert.match(page, /onChange=\{\(\) => toggleSelect\(event\)\}/);
  });

  it('选中键带 scope（视图/多库下 id 跨库重复）', () => {
    assert.match(page, /const rowKeyOf = useCallback\(\(e: Pick<EventView, 'id' \| 'scope'>\): string => `\$\{e\.scope \?\? ''\}:\$\{e\.id\}`, \[\]\);/);
  });

  it('换 scope / 切 tab 清掉多选并退出批量模式', () => {
    assert.match(page, /lastSelectionScopeRef/);
    assert.match(page, /setSelectedKeys\(new Set\(\)\);/);
    assert.ok((page.match(/setBatchMode\(false\)/g) ?? []).length >= 2, '换 scope 与切 tab 都要退出批量模式');
  });

  it('CSS 有勾选列与批量条样式', () => {
    assert.match(css, /\.gov-ev__check \{/);
    assert.match(css, /\.gov-pane__batch \{/);
  });
});

describe('③ 批量条与动作', () => {
  it('批量模式下渲染批量条（未勾选时动作禁用）：全选 / 批量归档（已归档视图为取消归档）/ 批量关闭 / 批量删除 / 取消', () => {
    assert.match(page, /\{batchMode \? \(\s*<div className="gov-pane__batch" role="group" aria-label="批量操作">/);
    assert.match(page, /已选 \{selectedEvents\.length\} 条/);
    assert.match(page, /onClick=\{\(\) => batchArchive\(selectedEvents\)\}/);
    assert.match(page, /onClick=\{\(\) => batchUnarchive\(selectedEvents\)\}/);
    assert.match(page, /onClick=\{\(\) => batchClose\(selectedEvents\)\}/);
    assert.match(page, /onClick=\{\(\) => void openBatchDeletePreview\(selectedEvents\)\}/);
    assert.match(page, /status === 'archived' \? \(/);
    assert.match(page, /disabled=\{busy \|\| !canWrite \|\| selectedEvents\.length === 0\}/);
  });

  it('批量操作走 runEventBatch 并按事件所属库传 scope；结果汇总成功/跳过/失败/沉淀排队', () => {
    assert.match(page, /const r = await runEventBatch\(action, chunk\)/);
    assert.match(page, /批量\$\{label\}完成：成功 \$\{res\.succeeded - skipCount\} 条/);
    assert.match(page, /res\.sinkQueued \?\? 0/);
    assert.match(page, /const BATCH_ACTION_LABEL: Record<EventBatchAction, string> = \{/);
  });

  it('批量删除两步：先 previewEventBatchDelete 弹窗，确认后带 planHash 执行', () => {
    assert.match(page, /previewEventBatchDelete\(targets\.map\(\(e\) => \(\{ scope: e\.scope \?\? eventScope, id: e\.id \}\)\)\)/);
    assert.match(page, /const planHashes = new Map<string, string>\(\);/);
    assert.match(page, /it\.plan\?\.planHash/);
    assert.match(page, /onConfirm=\{confirmBatchDelete\}/);
  });
});

describe('④ 批量删除确认弹窗', () => {
  it('展示可删/跳过计数与逐条跳过原因，确认按钮带数量', () => {
    assert.match(dialog, /批量删除 \{preview\.deletable\} 条事件/);
    assert.match(dialog, /以下 \{skips\.length\} 条将被跳过/);
    assert.match(dialog, /`确认删除 \$\{preview\.deletable\} 条`/);
    assert.match(dialog, /disabled=\{busy \|\| preview\.deletable === 0\}/);
  });
});

describe('⑤ 详情概要卡：归档开关', () => {
  it('按钮用 aria-pressed，文案随状态切换，未关闭禁用', () => {
    assert.match(card, /aria-pressed=\{archived === true\}/);
    assert.match(card, /\{archived \? '取消归档' : '归档'\}/);
    assert.match(card, /disabled=\{busy \|\| !canWrite \|\| !closed\}/);
    assert.match(card, /事件未关闭不能归档，请先流转到末位「已关闭」或终止事件/);
  });

  it('props 契约有 archived 与 onToggleArchive；已归档胶囊存在', () => {
    assert.match(cardTypes, /archived\?: boolean;/);
    assert.match(cardTypes, /onToggleArchive\?: \(\) => void;/);
    assert.match(card, /已归档：默认列表不显示/);
  });

  it('接线：onToggleArchive 调 setEventArchived(eventScope, active.id, !archived)', () => {
    assert.match(page, /onToggleArchive=\{\(\) => void run\(async \(\) => \{\s*const r = await setEventArchived\(eventScope, active\.id, !archived\);/);
  });
});

describe('⑥ 类型页：关闭后自动归档设置', () => {
  const typesSection = page.slice(page.indexOf("{tab === 'types' ? ("), page.indexOf('{/* 左：事件列表'));
  it('类型页有「关闭后自动归档」编辑块，1~365 校验、留空=关闭；天数输入框窄宽', () => {
    assert.match(typesSection, /gov-typedesc__archive-input/);
    assert.match(css, /\.gov-typedesc__archive-input \{ flex: 0 0 84px; width: 84px; margin-left: auto; \}/);
    assert.match(typesSection, /关闭后自动归档/);
    assert.match(page, /自动归档天数必须是 1~365 的整数，留空表示关闭/);
    assert.match(page, /const saveArchiveDays = \(\): void => \{/);
    assert.match(page, /const value = raw === '' \? null : Number\(raw\);/);
    assert.match(page, /patchType\(\(\) => \(\{ archiveAfterDays: value \}\)\)/);
  });

  it('patchType 透传 archiveAfterDays（!== undefined 才带）', () => {
    assert.match(page, /patch\.archiveAfterDays !== undefined \? \{ archiveAfterDays: patch\.archiveAfterDays \} : \{\}/);
    assert.match(page, /archiveAfterDays\?: number \| null;/);
  });
});

describe('⑦ API 层与契约', () => {
  it('governanceApi：setEventArchived / runEventBatch / previewEventBatchDelete 与类型字段', () => {
    assert.match(api, /export function setEventArchived\(scope: string, event: string, archived: boolean\)/);
    assert.match(api, /export function runEventBatch\(action: EventBatchAction, items: EventBatchItemInput\[\]\)/);
    assert.match(api, /export function previewEventBatchDelete\(items: EventBatchItemInput\[\]\)/);
    assert.match(api, /archiveAfterDays: number \| null;/);
    assert.match(api, /archivedAt: number \| null;/);
    assert.match(api, /status\?: 'open' \| 'closed' \| 'all' \| 'marked' \| 'archived';/);
  });

  it('governanceContract 与后端镜像：EventListItem / EventTypeDto / 详情 DTO 含新字段', () => {
    assert.match(contract, /archivedAt: number \| null;/);
    assert.match(contract, /archiveAfterDays: number \| null;/);
  });

  it('CSS 归档设置块样式存在', () => {
    assert.match(css, /\.gov-typedesc__archive \{/);
  });
});
