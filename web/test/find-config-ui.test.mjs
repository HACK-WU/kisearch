/**
 * AI 查找配置 UI（REQ-20261116-005 · S-01 前端）· 回归锁
 *
 * 三类断言：
 *   ① 草稿白名单必须搬运 `find`（漏一个子字段 = 保存时被静默清空，项目已踩过 4 次）；
 *   ② find 分组的渲染标记存在（范围多选、一期横幅、工具开关）；
 *   ③ 左栏不再出现"未接入"（检索范围已真实生效）。
 *
 * 运行：cd web && node --test test/find-config-ui.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});

const { clonePromptConfig } = await vite.ssrLoadModule('/src/chat/promptConfigClone.ts');

after(async () => { await vite.close(); });

const base = () => ({
  version: 1,
  prompt: { content: 'chat', at: 'a' },
  skills: [{ id: 'builtin-retrieval', name: 'knowledge-retrieval', description: '', content: 'c', builtin: true, enabled: true, at: 'a' }],
  tools: { ki_search: true },
  find: {
    prompt: { content: '找文档', at: 'b' },
    skills: [{ id: 'builtin-refs-locate', name: 'refs-locate', description: 'd', content: 'c2', builtin: true, enabled: true, at: 'b' }],
    tools: { ki_search: true, ki_get_module_info: false, ki_group_list: true, ki_tag_list: true },
    maxRounds: 4,
    maxCandidates: 12,
    timeoutMs: 45000,
    reasoningEffort: 'high',
    maxToolCalls: 12,
    autoRun: false,
    waitOnCreate: false,
  },
});

describe('① 草稿拷贝必须搬运 find（整份替换语义）', () => {
  it('子块全部保留，已取消的预算字段不再搬运', () => {
    const out = clonePromptConfig(base());
    assert.ok(out.find, 'find 域不得丢失');
    assert.equal(out.find.prompt.content, '找文档');
    assert.equal(out.find.skills.length, 1);
    assert.equal(out.find.tools.ki_get_module_info, false);
    assert.equal(out.find.reasoningEffort, 'high');
    // 2026-11-19：工具调用次数上限必须搬（漏搬 = 改别的配置一保存就被静默清空）
    assert.equal(out.find.maxToolCalls, 12, 'maxToolCalls 必须被搬运');
    // 2026-11-18：轮次 / 候选 / 超时预算整体取消 —— 草稿即使带着旧值也不再搬运
    assert.equal('maxRounds' in out.find, false, 'maxRounds 已取消');
    assert.equal('maxCandidates' in out.find, false, 'maxCandidates 已取消');
    // 2026-11-25：超时重新启用（默认 60s），必须搬运（漏搬 = 改别的配置一保存就被清空）
    assert.equal(out.find.timeoutMs, 45000, 'timeoutMs 必须被搬运');
    // 2026-12-10：自动触发开关（漏搬 = 改别的配置一保存就被清空）
    assert.equal(out.find.autoRun, false, 'autoRun 必须被搬运');
    // 2026-12-24：MCP 创建事件后等待查找（漏搬 = 改别的配置一保存就被清空）
    assert.equal(out.find.waitOnCreate, false, 'waitOnCreate 必须被搬运');
  });

  it('深拷：改草稿不影响原对象（否则"没保存也生效了"）', () => {
    const src = base();
    const out = clonePromptConfig(src);
    out.find.tools.ki_search = false;
    out.find.prompt.content = 'changed';
    assert.equal(src.find.tools.ki_search, true);
    assert.equal(src.find.prompt.content, '找文档');
  });

  it('find 缺省时不动其它字段', () => {
    const noFind = base();
    delete noFind.find;
    const out = clonePromptConfig(noFind);
    assert.equal(out.find, undefined);
    assert.equal(out.prompt.content, 'chat');
  });
});

describe('② 渲染标记', () => {
  const layerSrc = fs.readFileSync(path.join(webRoot, 'src/chat/PromptConfigLayer.tsx'), 'utf8');

  it('find 分组含：范围多选、工具开关、提示词卡（不再有「待生效」横幅）', () => {
    assert.match(layerSrc, /capability === 'find'/, '要有 find 专属分支');
    // 2026-11-25（批 3）：检索范围**白名单**已删除 —— 模型按问题自选 scope。
    // ⚠️ 不能全文 grep「检索范围」：2026-12-02 关联知识库的 hint 合法写着
    //    「不改变默认检索范围」（那是在解释关联只是候选提示）。只锁白名单那套标识符。
    assert.equal(/findScopeOptions/.test(layerSrc), false, '范围选择器已随块删除');
    assert.equal(/rangeWhitelist|scopeWhitelist/.test(layerSrc), false, '检索范围白名单不得回来');
    // REQ-20261118-004：取消 fast 后所有块都生效，「待生效」横幅必须消失
    assert.equal(/深度查找上线后生效/.test(layerSrc), false, '不得再出现「待生效」横幅');
    assert.match(layerSrc, /findToolGroups/, '工具清单由服务端下发，前端不硬编码');
    assert.match(layerSrc, /检索定位提示词/, '提示词卡名称已改口径');
  });

  it('find 分组含「工具调用上限」：边界与默认值都读服务端 limits，且没有"不限制"档', () => {
    assert.match(layerSrc, /工具调用上限/, '新增块必须渲染');
    assert.match(layerSrc, /findMinToolCalls[\s\S]{0,80}findMaxToolCalls/s, '取值边界由服务端下发，前端不硬编码');
    assert.match(layerSrc, /findToolCallsDefault/, '默认值也由服务端下发（「恢复默认」的目标值）');
    assert.match(layerSrc, /maxToolCalls/, '要写进 find 配置域');
    // 2026-11-19 用户拍板：默认 10 次，不允许"不限制"
    assert.equal(/留空\s*=\s*不限制/.test(layerSrc), false, '不得再有「留空 = 不限制」的口径');
    // 旧版 daemon 不返回上下界 → 必须锁住并说明，不能让人改完以为生效了
    assert.match(layerSrc, /findCallsSupported/, '缺字段时要有降级判断');
  });

  it('find 分组含「运行行为 → AI 查找自动触发」，且说明不写前 10 篇', () => {
    assert.match(layerSrc, /BehaviorSection/, '运行行为必须复用公共组件');
    assert.match(layerSrc, /AI 查找自动触发/, '开关名称');
    assert.match(layerSrc, /autoRun/, '要写进 find 配置域');
    assert.match(layerSrc, /waitOnCreate/, '新增「创建事件后等待查找结果」写同一配置域');
    assert.match(layerSrc, /useLlmAvailability\(\)/, 'LLM 状态统一读公共 Hook useLlmAvailability（不再读 prompt-config 的 llmReady）');
    const autoIdx = layerSrc.indexOf("name: 'AI 查找自动触发'");
    const waitIdx = layerSrc.indexOf("name: '创建事件后等待查找结果'");
    assert.ok(autoIdx > 0 && waitIdx > autoIdx, '两个运行行为开关都在');
    assert.match(layerSrc.slice(autoIdx, autoIdx + 320), /on: llmReady && findCfg\.autoRun !== false,\s*\.\.\.\(llmReady \? \{\} : \{ disabled: true, disabledHint: LLM_GATE_HINT \}\)/, '自动触发开关按关且 disabled');
    assert.match(layerSrc.slice(waitIdx, waitIdx + 340), /on: llmReady && findCfg\.waitOnCreate !== false,\s*\.\.\.\(llmReady \? \{\} : \{ disabled: true, disabledHint: LLM_GATE_HINT \}\)/, '创建后等待开关同样按关且 disabled');
    assert.equal(/前\s*10\s*篇/.test(layerSrc), false, '设置页说明不写内部截断数');
  });

  it('find 分支不再沿用「未接入」文案', () => {
    const findBlock = layerSrc.slice(layerSrc.indexOf("capability === 'find'"));
    const head = findBlock.slice(0, 4000);
    assert.equal(head.includes('未接入'), false, '检索范围已生效，不得再显示未接入');
  });

  it('左栏分组说明不含「未接入」', () => {
    const pageSrc = fs.readFileSync(path.join(webRoot, 'src/pages/AiSettingsPage.tsx'), 'utf8');
    assert.equal(pageSrc.includes('确定性检索 · 未接入'), false);
  });
});

describe('④ 查找面板：只有模型通道（REQ-20261118-004 取消 fast）', () => {
  const read = (rel) => fs.readFileSync(path.join(webRoot, 'src', rel), 'utf-8');

  it('面板不再有「快速 / 深度」切换，保留停止与 partial / parsed 透传', () => {
    const s = read('components/governance/FindRefPanel.tsx');
    assert.equal(/useState<'fast' \| 'deep'>/.test(s), false, '模式切换必须删除');
    assert.equal(s.includes('深度查找（AI）'), false, '模式入口按钮必须删除');
    assert.equal(s.includes('改用快速查找'), false, '兜底按钮无目标，必须删除');
    assert.ok(s.includes("const mode = 'deep' as const"), '通道固定为模型');
    assert.ok(s.includes('onClick={stop}'), '模型查找必须有停止');
    assert.ok(s.includes('partial: result.partial'), '结果不完整必须如实透给面板');
    assert.ok(s.includes('parsed: result.parsed'), '模型未给出可解析结果要与"没有相关文档"分开');
    /*
     * 2026-12-10：查找改为服务端后台 run（start + 轮询 + cancel），客户端不再持有
     * 长请求，也不再需要 95s 客户端超时 —— 硬超时在服务端（find-service，按 find.timeoutMs 与部署 cap 取 min），
     * 前端靠轮询拿终态。切页/刷新不中断由后台运行保证。
     */
    assert.equal(s.includes('95_000'), false, '客户端不再持有查找长请求');
    assert.ok(s.includes('getFindStatus'), '进度由轮询服务端运行态');
  });

  it('过程面板为 tools / verify 两步给出人话文案，且提示不完整', () => {
    const s = read('components/governance/AiProcessPanel.tsx');
    assert.ok(s.includes("case 'tools'"));
    assert.ok(s.includes("case 'verify'"));
    assert.ok(s.includes('partial.usedRounds'));
    assert.ok(s.includes('unconfirmedCount'));
    assert.ok(s.includes('gov-ai-proc__unconfirmed'), '被剔除的明细要可折叠展示（供排障）');
    assert.ok(s.includes('queuedMs'), '排队耗时要说出来，别让用户误以为检索慢');
  });

  it('查找 skill 卡片可点进正文编辑（一期遗留偏差已补）', () => {
    const s = read('chat/PromptConfigLayer.tsx');
    // ★ 锚语义形状而非字面量：卡片 DOM 已迁到 promptConfigSections（SkillSection 透 onEdit），
    //   这里要锁的是「查找侧把 onEdit 接到了 find-skill 弹窗」这条链路，不是某一行怎么写。
    assert.match(s, /onEdit=\{\(id\) =>[^}]*kind: 'find-skill', id/, '卡片要能打开编辑弹窗');
    assert.ok(s.includes("if (modal.kind === 'find-skill')"), '保存 / 恢复默认要处理该类型');

    // ★ 只读账号**也要能打开**（只读 ≠ 打不开）：PromptConfigModal 的约定是
    //   「可查看内容、保存被禁」，对话 / 分析两侧本来就如此；查找侧曾独有 `if (!readOnly)` 拦截，
    //   导致同一个账号在三条能力里三种待遇。三条 onEdit 都不应再带 readOnly 判断。
    const guarded = (s.match(/onEdit=\{\(id\) => \{ if \(!readOnly\)/g) ?? []).length;
    assert.equal(guarded, 0, '只读账号也应能查看 skill 正文（保存由弹窗自己拦）');
    const openers = (s.match(/onEdit=\{\(id\) => setModal\(\{ kind: '/g) ?? []).length;
    assert.equal(openers, 3, `对话 / 分析 / 查找三处 onEdit 都要能打开编辑弹窗，实际 ${openers} 处`);
  });
});

describe('analysis 分析前预取的 LLM 门禁', () => {
  const layerSrc = fs.readFileSync(path.join(webRoot, 'src/chat/PromptConfigLayer.tsx'), 'utf8');
  it('analysis.recall 裸开关：aria-checked 按关、disabled 与 readOnly 正交叠加', () => {
    assert.match(layerSrc, /aria-checked=\{llmReady && \(analysisCfg\.recall\?\.enabled !== false\)\}/);
    assert.match(layerSrc, /disabled=\{readOnly \|\| !llmReady\}/);
  });
});
