/**
 * ⑤ 模型配置列表 · 结构契约（源码锚点）
 * （2026-12-22：④ 号位让给「上下文注入预览」后顺延；本文件锚点改 ④→⑤）
 *
 * 为什么锁源码而不是渲染：`PromptConfigLayer` 的模型列表依赖 GET 的 `llmDefault` /
 * `llmApiKeySetIds` 与整份草稿队列，渲染夹具成本高于收益；本文件只锁**三条容易回退的口径**
 * （部署默认行显示真实模型ID、编辑入口显式存在、删到空显式提交空数组）。
 *
 * 运行：cd web && node --test test/model-config-list-ui.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const layer = fs.readFileSync(path.join(webRoot, 'src/chat/PromptConfigLayer.tsx'), 'utf-8');

function block(from, to) {
  const s = layer.indexOf(from);
  assert.ok(s > 0, `未找到锚点：${from}`);
  const e = layer.indexOf(to, s);
  assert.ok(e > s, `未找到块结束：${to}`);
  return layer.slice(s, e);
}

describe('模型列表 · 部署默认行', () => {
  const row = block('{modelDefaultAvailable && (', ')}\n                </div>');

  it('模型ID 列取 llmDefault.model（不是写死的文案）', () => {
    assert.match(row, /data\.llmDefault\?\.model/, '默认行必须显示 config.yaml 的真实模型ID');
    assert.doesNotMatch(row, />\s*部署默认（config\.yaml · 只读）\s*</, '模型ID 不得被写死文案顶掉');
    assert.match(row, /ar-model__tag/, '「部署默认 · 只读」应作小标签存在');
  });

  it('上游地址与用户行同口径（走 host 归一，完整地址挂 title）', () => {
    assert.match(row, /modelURLHost\(data\.llmDefault\?\.baseURL\)/);
    assert.match(row, /title=\{data\.llmDefault\?\.baseURL \?\? ''\}/);
  });
});

describe('模型列表 · 操作列', () => {
  const ops = block('<span role="cell" className="ar-ops">', '\n                      </div>');

  it('手动新增的模型有显式 [编辑] 入口（点模型ID 仍可用）', () => {
    assert.match(ops, />\s*编辑\s*</, '操作列应有「编辑」按钮');
    assert.match(ops, />\s*删除\s*</, '操作列应保留「删除」');
    assert.match(ops, /onClick=\{\(\) => openModelEdit\(m\)\}/, '「编辑」应打开该条模型的抽屉');
  });
});

describe('模型列表 · 启用态与清空口径', () => {
  it('activeModelId 为 null（旧版落盘）按「未启用任何条目」处理', () => {
    assert.match(layer, /const activeModelId = sharedCfg\.activeModelId \?\? undefined;/);
    assert.match(layer, /aria-checked=\{activeModelId === undefined\}/, '部署默认开关不得因 null 显示成关');
  });

  it('删到空仍显式提交 models 数组（服务端把键缺省当"本次不涉及"）', () => {
    const fn = block('const deleteModelEntry = ', '  };\n');
    assert.match(fn, /nextShared\.models = list;/, '必须显式带 models: []，否则清空不掉');
    assert.doesNotMatch(fn, /delete nextShared\.models/, '不得删键（删键 = 沿用磁盘现值）');
  });
});

describe('模型抽屉 · 保存口径（审查 Q1 / Q3 / Q9）', () => {
  const drawer = block('{modelDrawer && (', '\n            )}\n              </>');

  it('无「仍然保存」绕过：探测失败即不落盘', () => {
    assert.doesNotMatch(layer, />\s*仍然保存\s*</, '绕过按钮已删除（需求负向场景：不谎报已通过）');
    assert.doesNotMatch(layer, /runModelSave\(true\)/, '不得再有跳过检查的调用');
    assert.match(layer, /const runModelSave = async \(\)/, 'runModelSave 不应带 skipCheck 参数');
    assert.match(drawer, /连通性检查未通过，未保存/, '失败提示须明说"未保存"');
  });

  it('编辑态提供「清除该条密钥」勾选（apiKey: null 的界面入口）', () => {
    assert.match(drawer, /清除该条密钥/);
    assert.match(drawer, /modelDrawer\.mode === 'edit' && modelKeySetIds\.includes\(modelDrawer\.id\)/, '只在编辑已设密钥的条目时出现');
    assert.match(layer, /clearingKey \? \{ \.\.\.entry, apiKey: null \}/, '落盘须显式提交 apiKey: null');
  });

  it('落盘结果未结算前不关抽屉；失败保表单并明示', () => {
    assert.match(layer, /const queued = commit\(/, '模型保存须等 commit 结算');
    assert.match(layer, /检查已通过，但保存失败/, '失败文案要区分"检查通过 / 保存失败"');
    assert.doesNotMatch(layer, /setModelDrawer\(null\);\n\s*\};/, '不能在 commit 之后立刻关抽屉');
  });
});

describe('落盘队列 · 结算与上限（二审 Q9 / Q11）', () => {
  it('结算回调随载荷走：queued → inflight 在取走草稿那一刻转移', () => {
    assert.match(layer, /inflightSettleRef\.current = queuedSettleRef\.current;/, '回调必须与本次载荷绑定');
    assert.match(layer, /const settle = inflightSettleRef\.current;/, '消费的是本次在途的回调');
    assert.doesNotMatch(layer, /const settleRef = useRef/, '不得回到"完成即消费最新回调"的单槽写法');
  });

  it('达到条数上限时禁用「＋ 添加模型」，上限由服务端下发', () => {
    assert.match(layer, /disabled=\{readOnly \|\| modelList\.length >= modelsMax\}/);
    assert.match(layer, /data\?\.modelsMax \?\? 20/);
  });

  it('探测请求带客户端超时，挂起不会把抽屉锁死', () => {
    const api = fs.readFileSync(path.join(webRoot, 'src/api/aiResourcesApi.ts'), 'utf-8');
    assert.match(api, /signal: AbortSignal\.timeout\(20_000\)/);
    assert.match(api, /MODEL_CHECK_TIMEOUT/);
  });
});

describe('上下文刻度卡 · 生效来源透出', () => {
  it('顶层未覆盖但启用条目带 contextChars 时，说明实际生效来自该条目', () => {
    assert.match(layer, /实际生效跟随已启用模型/, '否则卡片显示的"默认"值与系统实际用的值不一致');
    assert.match(layer, /!ctxOverridden && activeModel\?\.contextChars !== undefined/);
  });
});

describe('模型可用性检测入口（复用 model/check 探测端点）', () => {
  const cardHead = block('<section className="ar-card" aria-labelledby="arModelTitle">', '<div className="ar-table ar-table--model"');

  it('卡片头部有「检测」按钮：打开选模型弹窗（autoStart=false），默认选中当前启用/默认模型', () => {
    assert.match(cardHead, />\s*检测\s*<\/button>/, '卡片头部应有「检测」按钮');
    assert.match(cardHead, /openModelProbe\(defaultModelProbeKey\(modelProbeOptions, activeModelId\), false\)/);
    assert.match(cardHead, />\s*＋ 添加模型\s*<\/button>/, '保留原「＋ 添加模型」入口');
  });

  it('每行与部署默认行都有行内「检测」按钮：预选该行并立即开测（autoStart=true）', () => {
    assert.match(layer, /onClick=\{\(\) => openModelProbe\(m\.id, true\)\}/);
    assert.match(layer, /onClick=\{\(\) => openModelProbe\(MODEL_PROBE_DEFAULT_KEY, true\)\}/);
  });

  it('弹窗：Portal 挂 body、下拉选模型、Esc 拦截冒泡；载荷统一经 buildModelProbePayload（不带 apiKey 由纯函数单测锁）', () => {
    const dialog = fs.readFileSync(path.join(webRoot, 'src/chat/ModelProbeDialog.tsx'), 'utf-8');
    assert.match(dialog, /createPortal\(/);
    assert.match(dialog, /document\.body/);
    assert.match(dialog, /<select/);
    assert.match(dialog, /e\.stopPropagation\(\)/);
    assert.match(dialog, /buildModelProbePayload\(/, '探测载荷必须走纯函数 buildModelProbePayload，不得就地拼装');
  });
});
