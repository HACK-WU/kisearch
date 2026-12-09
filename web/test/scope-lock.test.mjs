/**
 * scope-lock.test.mjs —— 「AI 对话生成中禁止切换 scope」的结构性守卫（2026-11-30）
 *
 * 真机走查在 plan 台账里，这里挡结构性回归：
 *   1. 锁必须挂在 `scopeContext.setScope` 唯一写入口，而不是只改选择器（否则深链能绕道）
 *   2. 顶栏必须按 `chatStreaming` 注册 / 释放锁，并下传 `locked`
 *   3. `ChatPanel` 的「切 scope 必 abort」契约不得被删（锁只是前置拦截）
 *   4. 锁定态必须拦键盘并给出原因，样式与 loading 区分
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf-8');

const lock = read('src/lib/scopeSwitchLock.ts');
const ctx = read('src/lib/scopeContext.tsx');
const shell = read('src/layouts/AppShell.tsx');
const picker = read('src/components/ScopeSelect.tsx');
const css = read('src/styles/ki.css');
const chat = read('src/chat/ChatPanel.tsx');

test('守卫模块提供锁原因 / 写入判定 / 拦截订阅', () => {
  assert.ok(lock.includes('export const SCOPE_SWITCH_LOCKED_REASON'), '锁定原因应只有一份文案');
  assert.ok(lock.includes('export function setScopeSwitchLock'), '应提供注册 / 释放锁的入口');
  assert.ok(lock.includes('export function canSwitchScope'), '写入口应能查询是否允许切换');
  assert.ok(lock.includes('export function subscribeScopeSwitchBlocked'), '被拦截时要能通知提示宿主');
  assert.ok(lock.includes('blockedListeners'), '拦截通知不能是空实现');
  assert.ok(lock.includes('NOTIFY_INTERVAL_MS'), '重复拦截需节流，防深链轮询刷屏');
});

test('锁挂在 setScope 唯一写入口，覆盖全部调用方', () => {
  assert.ok(ctx.includes("from './scopeSwitchLock'"), 'scopeContext 应接入守卫');
  assert.ok(/setScope = useCallback\([\s\S]{0,400}?canSwitchScope\(\)/.test(ctx), 'setScope 写之前必须过守卫');
  assert.ok(ctx.includes("'ki-web:scope'"), '持久化键应仍在 scopeContext');
  for (const rel of [
    'src/components/ScopeSelect.tsx',
    'src/pages/SearchPage.tsx',
    'src/pages/BrowsePage.tsx',
    'src/components/ModuleDrawer.tsx',
  ]) {
    assert.ok(!read(rel).includes('ki-web:scope'), `${rel} 不应绕开 setScope 直接写持久化`);
  }
});

test('顶栏按 chatStreaming 注册锁、下传 locked 并渲染拦截提示', () => {
  assert.ok(shell.includes('setScopeSwitchLock(chatStreaming ? SCOPE_SWITCH_LOCKED_REASON : null)'), '锁应跟随全局流');
  assert.ok(shell.includes('return () => setScopeSwitchLock(null)'), '卸载 / 流结束必须释放锁');
  assert.ok(shell.includes('<ScopeSelect locked={chatStreaming}'), '顶栏选择器应接收锁状态');
  assert.ok(shell.includes('subscribeScopeSwitchBlocked'), '应订阅拦截事件');
  // 2026-12-09：拦截提示从本文件私有的 `.ki-toast--show` 迁到统一提示出口（components/Toast.tsx）。
  // 断言锚点跟随迁移，但**意图不变** —— 深链被拦时必须有可见提示，不能只靠选择器内的 title。
  // 用「订阅回调里出现 toast.push」判定，不跨注释匹配（注释里的换行会让宽松正则失配）。
  const subscribeBlock = shell.slice(shell.indexOf('subscribeScopeSwitchBlocked('));
  assert.ok(
    subscribeBlock.slice(0, 400).includes('toast.push('),
    '深链被拦时要有可见提示（走统一 toast 出口）',
  );
  assert.ok(shell.includes('<ToastHost'), '全局提示宿主必须挂载，否则 toast.push 无处渲染');
  assert.ok(!shell.includes('ki-toast--show'), '私有实现应已退役（与新组件类名冲突）');
});

test('选择器锁定态拦截展开 / 选择 / 键盘并自动收起', () => {
  assert.ok(picker.includes('locked?: boolean'), '选择器应支持 locked');
  assert.ok(/const pick = [\s\S]{0,160}?if \(locked\) return;/.test(picker), 'pick 必须有兜底拦截');
  assert.ok(/const openPicker = [\s\S]{0,120}?isLoading \|\| locked/.test(picker), '锁定态不得展开');
  assert.ok(picker.includes('tabIndex={locked ? -1 : 0}'), '锁定态应退出 Tab 序');
  assert.ok(picker.includes('aria-disabled={locked'), '读屏应能感知禁用');
  assert.ok(picker.includes('SCOPE_SWITCH_LOCKED_REASON'), '应给出禁用原因');
  assert.ok(/if \(!locked\) return;[\s\S]{0,80}?setOpen\(false\)/.test(picker), '生成开始时应自动收起面板');
  assert.ok(picker.includes('disabled={isLoading || locked}'), '输入框与开关按钮都应禁用');
});

test('锁定样式存在且与 loading 的 wait 光标区分', () => {
  assert.ok(css.includes('.ki-scope-picker--locked'), '应有锁定态样式');
  assert.ok(/\.ki-scope-picker--locked[\s\S]{0,200}?cursor: not-allowed/.test(css), '锁定不是加载中');
});

test('ChatPanel 的切 scope → abort 既有契约未被删改', () => {
  // 窗口放宽到 800：2026-12-02 在 `if (scopeChanged)` 块内加了「跨库不续流」的说明注释，
  // 原文 200 字符的间距已装不下（契约本身未变，abort 与 setActiveConv 仍同进同退）。
  // REQ-20261202-004 起 `stream.abort()` 不传参 = 停**全部会话**的流（分桶后语义）。
  assert.ok(/if \(scopeChanged\) \{[\s\S]{0,800}?stream\.abort\(\)/.test(chat), '既有中止契约必须保留（锁只做前置拦截）');
  assert.ok(/if \(scopeChanged\) \{[\s\S]{0,1200}?setActiveConv/.test(chat), 'abort 与 setActiveConv 必须同进同退');
});
