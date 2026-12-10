/**
 * find-background-ui.test.mjs —— 「AI 查找」后台化的前端回归锁（2026-12-10）
 *
 * 守的是这次改造的接线（行为由服务端单测覆盖）：
 *   ① 面板不再持有流式请求，也不再在卸载时 abort（切页必须不中断）；
 *   ② 面板走 start / status / cancel 三个接口，轮询 1.5s；
 *   ③ 事件页能按运行态恢复面板，并提供「查看候选」入口。
 *
 * 运行：cd web && node --test test/find-background-ui.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf8');

const panelSrc = read('src/components/governance/FindRefPanel.tsx');
const pageSrc = read('src/pages/EventsPage.tsx');
const apiSrc = read('src/api/governanceApi.ts');

describe('① 面板不再绑页面生命周期', () => {
  it('不再使用流式查找接口', () => {
    assert.equal(/findRefCandidatesStream/.test(panelSrc), false, '面板不得再走 SSE（切页会被 abort）');
  });

  it('不再自己创建 AbortController / 在 cleanup 里 abort', () => {
    assert.equal(/new AbortController\(/.test(panelSrc), false, '取消应交给服务端 cancel，而不是组件卸载');
    assert.equal(/ctrlRef/.test(panelSrc), false, 'cleanup 里不得再 abort（切页必须继续跑）');
  });

  it('走 start / status / cancel 三接口，并轮询 1.5s', () => {
    assert.match(panelSrc, /startFind\(/, '启动走 startFind');
    assert.match(panelSrc, /getFindStatus\(/, '进度走 getFindStatus');
    assert.match(panelSrc, /cancelFind\(/, '停止走服务端 cancelFind');
    assert.match(panelSrc, /window\.setInterval\([\s\S]{0,80}1_500\)/, '轮询间隔应与 AI 分析同档（1.5s）');
    assert.match(panelSrc, /离开本页不会中断/, '文案要如实告诉用户切页不会中断');
  });
});

describe('② 事件页恢复与入口', () => {
  it('面板支持 resume，事件页按运行态自动恢复', () => {
    assert.match(panelSrc, /resume\?:\s*boolean/, '面板要有 resume 打开方式');
    assert.match(pageSrc, /resume=\{findMode === 'resume'\}/, '事件页要把打开方式传给面板');
    assert.match(pageSrc, /getFindStatus\(eventScope, id, \{ meta: true \}\)/, '进事件页要读一次运行态（meta 轻量口径）');
    assert.match(pageSrc, /r\.find\?\.status === 'running'/, '在跑时自动恢复面板');
  });

  it('切事件用事件 id 闸门，避免新事件先跑一次后台查找', () => {
    assert.match(pageSrc, /findRefEventId/, '面板打开要记录对应事件 id');
    assert.match(pageSrc, /findPanelOpen/, '渲染用派生开关（id 不匹配即卸载）');
    assert.match(pageSrc, /findRefEventId === active\?\.id/, 'id 不匹配时面板不得渲染');
  });

  it('总结卡提供「查看候选」入口', () => {
    assert.match(pageSrc, /查看候选/, '已完成的结果要能回看候选');
    assert.match(pageSrc, /setFindMode\('resume'\)/, '「查看候选」走恢复而不是重跑');
  });
});

describe('③ 客户端 API 契约', () => {
  it('三个端点路径正确', () => {
    assert.match(apiSrc, /\/find`/, '启动端点 POST /find');
    assert.match(apiSrc, /\/find\?\$\{params\}/, '状态端点 GET /find?scope=');
    assert.match(apiSrc, /\/find\/cancel`/, '停止端点 POST /find/cancel');
  });

  it('类型来自契约副本（不在 API 里手抄形状）', () => {
    assert.match(apiSrc, /FindRunViewDto/, '运行态类型必须引用 governanceContract');
  });
});
