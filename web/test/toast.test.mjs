/**
 * toast.test.mjs —— 统一提示（Toast）的队列判据与接线
 *
 * 2026-12-09 首版。分两段（沿用 `events-notice.test.mjs` 的写法）：
 *   ① **真值表**：直接 import `src/lib/toastQueue.ts`（node 22 的类型擦除）跑挤掉规则，
 *      把「谁该被挤掉 / 谁必须留存」钉死。判据写反会要么错误提示被成功顶掉、
 *      要么同屏堆到看不见下面的操作。
 *   ② **接线守卫**：判据对了但没接进 AppShell，功能照样是死的，
 *      故对源码做静态断言（本项目 web 侧没有组件测试环境）。
 *
 * 运行：cd web && npm test
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const {
  TONE_PRIORITY, TONE_DURATION_MS, MAX_VISIBLE, EXIT_MS,
  dismissDelayMs, pickEvictionVictim, toastRole,
} = await import(pathToFileURL(path.join(webRoot, 'src/lib/toastQueue.ts')).href);

const shellSrc = readFileSync(path.join(webRoot, 'src/layouts/AppShell.tsx'), 'utf8');
const toastSrc = readFileSync(path.join(webRoot, 'src/components/Toast.tsx'), 'utf8');
const eventsPageSrc = readFileSync(path.join(webRoot, 'src/pages/EventsPage.tsx'), 'utf8');
const cssSrc = readFileSync(path.join(webRoot, 'src/styles/ki.css'), 'utf8');
const viewsCssSrc = readFileSync(path.join(webRoot, 'src/styles/views.css'), 'utf8');
const govCssSrc = readFileSync(path.join(webRoot, 'src/styles/governance.css'), 'utf8');
const iconsSrc = readFileSync(path.join(webRoot, 'src/components/icons.tsx'), 'utf8');

/** 造一条队列项 */
const item = (id, tone, bornAt = id, extra = {}) => ({
  id, tone, bornAt, text: `t${id}`, autoDismiss: true, leaving: false, ...extra,
});

describe('档位常量', () => {
  it('4 档齐全且 danger 权重最高（错误永远不被低档顶掉）', () => {
    assert.deepEqual(Object.keys(TONE_PRIORITY).sort(), ['danger', 'info', 'success', 'warn']);
    assert.equal(TONE_PRIORITY.danger, Math.max(...Object.values(TONE_PRIORITY)));
    assert.ok(TONE_PRIORITY.danger > TONE_PRIORITY.warn);
    assert.ok(TONE_PRIORITY.warn > TONE_PRIORITY.success);
    assert.ok(TONE_PRIORITY.success > TONE_PRIORITY.info);
  });

  it('时长单调：越严重停留越久（错误不能一闪而过）', () => {
    assert.ok(TONE_DURATION_MS.danger > TONE_DURATION_MS.warn);
    assert.ok(TONE_DURATION_MS.warn > TONE_DURATION_MS.info);
    assert.ok(TONE_DURATION_MS.info > TONE_DURATION_MS.success);
  });

  it('同屏上限与退场时长是有限正数', () => {
    assert.ok(Number.isInteger(MAX_VISIBLE) && MAX_VISIBLE > 0);
    assert.ok(Number.isFinite(EXIT_MS) && EXIT_MS > 0);
  });
});

describe('dismissDelayMs（是否自动消失）', () => {
  it('autoDismiss: true → 按档位给时长', () => {
    assert.equal(dismissDelayMs({ tone: 'success', autoDismiss: true }), TONE_DURATION_MS.success);
    assert.equal(dismissDelayMs({ tone: 'danger', autoDismiss: true }), TONE_DURATION_MS.danger);
  });

  it('autoDismiss: false → null（组件据此不挂 timer、不画倒计时条）', () => {
    assert.equal(dismissDelayMs({ tone: 'danger', autoDismiss: false }), null);
    assert.equal(dismissDelayMs({ tone: 'success', autoDismiss: false }), null);
  });

  it('常驻档不因档位不同而改变结论', () => {
    for (const tone of ['info', 'success', 'warn', 'danger']) {
      assert.equal(dismissDelayMs({ tone, autoDismiss: false }), null, `${tone} 常驻应为 null`);
    }
  });
});

describe('toastRole（无障碍播报）', () => {
  it('warn / danger 是 alert（需即时播报），info / success 是 status', () => {
    assert.equal(toastRole('warn'), 'alert');
    assert.equal(toastRole('danger'), 'alert');
    assert.equal(toastRole('info'), 'status');
    assert.equal(toastRole('success'), 'status');
  });
});

describe('pickEvictionVictim（挤掉规则）', () => {
  it('未超限 → 不挤任何人', () => {
    assert.equal(pickEvictionVictim([]), null);
    assert.equal(pickEvictionVictim([item(1, 'success')]), null);
    assert.equal(pickEvictionVictim([item(1, 'success'), item(2, 'warn'), item(3, 'danger')]), null);
  });

  it('恰好等于上限 → 不挤（边界不能算错）', () => {
    const full = [item(1, 'info'), item(2, 'success'), item(3, 'warn')];
    assert.equal(full.length, MAX_VISIBLE);
    assert.equal(pickEvictionVictim(full), null);
  });

  it('超限时挤掉优先级最低的那条', () => {
    const list = [item(1, 'danger'), item(2, 'info'), item(3, 'success'), item(4, 'warn')];
    const victim = pickEvictionVictim(list);
    assert.equal(victim.tone, 'info', 'info 权重最低，应先走');
  });

  it('★ 错误提示永远不被成功提示顶掉（2026-11-19 事故的回归锁）', () => {
    // 事故原样：删除成功提示在前，随后 404 错误提示进来；反向也要成立 ——
    // 无论顺序如何，被挤掉的都不能是 danger。
    const list = [item(1, 'success', 1), item(2, 'success', 2), item(3, 'success', 3), item(4, 'danger', 4)];
    const victim = pickEvictionVictim(list);
    assert.equal(victim.tone, 'success');
    assert.notEqual(victim.tone, 'danger');
  });

  it('同优先级挤掉最旧的（保留最新信息）', () => {
    const list = [item(1, 'success', 100), item(2, 'success', 200), item(3, 'success', 300), item(4, 'success', 400)];
    const victim = pickEvictionVictim(list);
    assert.equal(victim.id, 1, 'bornAt 最小的先走');
  });

  it('优先级优先于时间：低级别即使最新也先走', () => {
    const list = [item(1, 'danger', 1), item(2, 'danger', 2), item(3, 'danger', 3), item(4, 'info', 9999)];
    const victim = pickEvictionVictim(list);
    assert.equal(victim.tone, 'info', 'info 虽然最新，但优先级最低');
  });

  it('★ 退场中的条目仍在候选池里（否则「最多 3 条」被架空）', () => {
    // 实测踩坑：退场动画 140ms 期间条目若被移出队列，同步连发会 6 条同时在屏。
    // 判据必须只看「在屏条数」，不看「存活条数」。
    const list = [
      item(1, 'success', 1, { leaving: true }),
      item(2, 'success', 2, { leaving: true }),
      item(3, 'success', 3),
      item(4, 'success', 4),
    ];
    // 「在屏条数」判据 = list.length（退场中的也算），onScreenCount 包装已移除
    assert.equal(list.length, 4, '退场中的条目仍占 DOM 位置，必须算进在屏条数');
    assert.ok(pickEvictionVictim(list), '4 条在屏必须挤掉一条');
  });

  it('全为常驻档时同样受上限约束（不能无限堆）', () => {
    const list = [
      item(1, 'danger', 1, { autoDismiss: false }),
      item(2, 'danger', 2, { autoDismiss: false }),
      item(3, 'danger', 3, { autoDismiss: false }),
      item(4, 'danger', 4, { autoDismiss: false }),
    ];
    const victim = pickEvictionVictim(list);
    assert.equal(victim.id, 1, '同级常驻也按时间挤掉最旧的');
  });
});

describe('接线守卫（判据对了还得真的接上）', () => {
  it('AppShell 挂载了全局提示宿主', () => {
    assert.ok(shellSrc.includes('<ToastHost'), '宿主必须挂载，否则 toast.push 无处渲染');
  });

  it('AppShell 的 scope 拦截提示走统一出口，不再用私有 .ki-toast--show', () => {
    assert.ok(shellSrc.includes('subscribeScopeSwitchBlocked'), '应订阅拦截事件');
    assert.ok(shellSrc.includes('toast.push('), '拦截应走统一出口');
    assert.ok(!shellSrc.includes('ki-toast--show'), '私有实现应已退役（与新组件类名冲突）');
  });

  it('组件复用 Notice 的语气色阶，不另起配色', () => {
    assert.ok(toastSrc.includes("'ki-notice'"), '卡片本体应复用 .ki-notice');
    assert.ok(toastSrc.includes('ki-notice--${item.tone}'), '档位类名应与 Notice 同源');
    assert.ok(toastSrc.includes("from '@/components/icons'"), '图标应复用站内 Icon');
  });

  it('4 档图标全部在 icons.tsx 里存在（否则 Icon 返回 null 静默丢图标）', () => {
    for (const name of ['info', 'check-circle', 'warn', 'x-circle', 'x']) {
      assert.ok(iconsSrc.includes(`${name}:`) || iconsSrc.includes(`'${name}':`), `图标 ${name} 必须存在`);
    }
    // ★ 关闭图标必须真的画得出来（2026-12-09 真机走查抓到）：
    // `x` 是描边路径，SVG 默认 fill:#000 + stroke:none 会让线段完全不可见。
    const noComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
    const closeIcon = noComments.slice(noComments.indexOf('.ki-toast__close-icon {'), noComments.indexOf('}', noComments.indexOf('.ki-toast__close-icon {')));
    assert.ok(/fill:\s*none/.test(closeIcon), '关闭图标必须 fill: none（否则线段被填充成零面积）');
    assert.ok(/stroke:\s*currentColor/.test(closeIcon), '关闭图标必须 stroke: currentColor（否则无描边）');
  });

  it('常驻档必须给手动关闭入口（否则用户无法消除）', () => {
    assert.ok(toastSrc.includes('aria-label="关闭提示"'), '关闭按钮必须有 aria-label');
    assert.ok(toastSrc.includes('ki-notice__close'), '应复用 Notice 的关闭按钮样式');
  });

  it('浮层四要素（项目记忆：错误库/Web前端界面）', () => {
    const hostBlock = cssSrc.slice(cssSrc.indexOf('.ki-toast-host {'), cssSrc.indexOf('}', cssSrc.indexOf('.ki-toast-host {')));
    assert.ok(/pointer-events:\s*none/.test(hostBlock), '宿主必须 pointer-events: none，否则挡下方按钮');
    assert.ok(/position:\s*fixed/.test(hostBlock), '必须 fixed，不参与文档流、不推挤布局');
    // ★ 层级必须高于抽屉与遮罩（抽屉 1000 / 遮罩 1020 / 数据源详情抽屉 1060）——
    // 任务详情与数据源详情的操作反馈都在抽屉内触发，低于抽屉会被盖住看不见。
    // 这正是旧 `.ki-ds-flash-stack` 用 1100 的原因（原注释「高于详情抽屉遮罩 1020…开抽屉时仍可见」），
    // 迁移时不能丢这条结论（code-review N2 抓到的行为回退）。
    assert.ok(/z-index:\s*1100/.test(hostBlock), 'z-index 必须 1100（高于抽屉 1000~1060）');
    // ★ 必须让开顶栏操作区（实测占 top 9~41px）：top:20px 会与顶栏重叠 21px、
    // 盖住「AI 对话」按钮与任务徽标（2026-12-09 真机走查抓到的真实缺陷）。
    assert.ok(/top:\s*56px/.test(hostBlock), 'top 必须 56px（低于顶栏操作区底边 41px）');
    assert.ok(!/top:\s*var\(--ki-space-5\)/.test(hostBlock), '不得退回 20px（会遮挡顶栏）');
  });

  it('★ 倒计时轨道色不得引用未定义的 --notice-wash', () => {
    // 项目 ki.css 的 `.ki-notice--*` 只定义 bg/ink/border，没有 --notice-wash
    // （参考库 tokens.css 有，项目未落地）⇒ var() 无 fallback 会让整条声明失效、轨道透明。
    const noComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!noComments.includes('var(--notice-wash'), '不得引用未定义的 --notice-wash');
    assert.ok(!/--notice-wash:/.test(noComments), '若要用 --notice-wash，须先在 .ki-notice--* 里定义');
  });

  it('退场动画 + 减少动效兜底', () => {
    assert.ok(cssSrc.includes('ki-toast--leaving'), '退场应走动画而非直接卸载');
    assert.ok(cssSrc.includes('prefers-reduced-motion'), '必须尊重减少动效偏好');
  });

  it('★ 不显示任何倒计时条 / 动态条（用户 2026-12-09 要求）', () => {
    // 提示是否会自动消失不必在视觉上预告：自动消失的按档位时长收掉、
    // 常驻的留到用户点 ✕，两者只靠「有没有 ✕ 可点」区分。
    const noComments = toastSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.ok(!noComments.includes('ki-toast__progress'), '组件不得渲染倒计时条');
    const cssNoComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/\.ki-toast__progress[\s{,-]/.test(cssNoComments), '倒计时条样式应已删除');
    assert.ok(!cssNoComments.includes('ki-toast-countdown'), '倒计时动画关键帧应已删除');
    // 反向锁：自动消失的计时逻辑本身必须仍在（否则提示永不消失）
    assert.ok(toastSrc.includes('dismissDelayMs'), 'store 层仍须按档位时长挂 timer');
  });

  it('宿主未挂载时 fail-loud（不静默累积过期提示）', () => {
    assert.ok(toastSrc.includes('listeners.size === 0'), 'push 必须检测宿主是否已订阅');
    assert.ok(toastSrc.includes('console.warn'), '未挂载时应 warn，而非静默写 store');
    assert.ok(/listeners\.size === 0[\s\S]{0,200}?return -1/.test(toastSrc), '未挂载应提前返回，不写 store');
  });

  it('★ 会话失效 / 卸载必须真清空 items（不留退场动画）', () => {
    // challenger 质疑 #1/#2：只标 leaving 会让 items 永久停在「全 leaving」——
    // 下次挂载时旧账号的错误原文会闪一下；卸载只清 timers 的话残留条目还会「永生」
    // （timer 只在 push 时挂，残留的自动消失档永远不会再消失）。
    const clearBlock = toastSrc.slice(toastSrc.indexOf('function clear(): void'), toastSrc.indexOf('function clear(): void') + 400);
    assert.ok(clearBlock.includes('items = []'), 'clear() 必须直接清空 items');
    assert.ok(!clearBlock.includes('leaving: true'), 'clear() 不得走退场动画（宿主可能同时在卸载，dropLeaving 会被 cleanup 取消）');
    const unmountBlock = toastSrc.slice(toastSrc.indexOf('卸载时清掉所有 timer'), toastSrc.indexOf('卸载时清掉所有 timer') + 500);
    assert.ok(unmountBlock.includes('items = []'), '卸载时必须同时清空 items（否则残留提示在新会话复活）');
  });

  it('★ run() 刷新阶段失败不得覆盖已给出的成功提示', () => {
    // challenger 质疑 #4：fn() 成功后弹成功提示，紧随的 loadList/loadDetail 失败再弹 danger
    // ⇒ 同屏出现「成功 + 失败」两条矛盾提示，用户会以为操作失败。
    const runBlock = eventsPageSrc.slice(eventsPageSrc.indexOf('const run = async'), eventsPageSrc.indexOf('const run = async') + 1200);
    assert.ok(runBlock.includes('刷新失败不覆盖已给出的成功提示'), '刷新失败必须静默');
    assert.ok(/catch \{\s*\/\* 刷新失败不覆盖/.test(runBlock), '刷新阶段需独立的空 catch');
  });

  it('★ 旧 `.ki-toast` 规则必须已删除（否则 opacity:0 会让新提示永久不可见）', () => {
    // 2026-12-09 实测踩坑：旧私有实现靠 `.ki-toast--show` 从 opacity:0 切到 1，
    // 新组件不加 `--show` 类 ⇒ 同名规则残留会让提示完全看不见。
    const noComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/\.ki-toast--show\s*\{/.test(noComments), '旧 `.ki-toast--show` 规则必须删除');
    assert.ok(
      !/\.ki-toast\s*\{[^}]*opacity:\s*0/.test(noComments),
      '`.ki-toast` 不得带 opacity: 0（新组件不靠 --show 类切换可见性）',
    );
    // 同名规则只能有一份，避免新旧两套样式叠加
    assert.equal((noComments.match(/\.ki-toast\s*\{/g) || []).length, 1, '`.ki-toast` 规则块应只有一份');
  });

  it('退役的旧提示 CSS 已删除（views-toast / ki-ds-flash / gov-page-toast）', () => {
    for (const cls of ['views-toast', 'ki-ds-flash', 'gov-page-toast']) {
      const src = cls === 'views-toast' ? viewsCssSrc : cls === 'gov-page-toast' ? govCssSrc : cssSrc;
      const noComments = src.replace(/\/\*[\s\S]*?\*\//g, '');
      assert.ok(!new RegExp(`\\.${cls}[\\s{,:]`).test(noComments), `.${cls} 规则应已删除`);
    }
  });
});

describe('事件详情页全量迁移（用户 2026-12-09 要求）', () => {
  it('旧实现已退役', () => {
    // 注释里仍会提及 `.gov-page-toast`（留档说明为何退役），故只断言「不再被用作 className」
    assert.ok(
      !/className=\{?`?[^`\n]*gov-page-toast/.test(eventsPageSrc),
      '`.gov-page-toast` 不应再作为 className 使用',
    );
    assert.ok(!eventsPageSrc.includes('useState<{ tone: \'ok\' | \'err\'; text: string } | null>'), '私有 message state 应已退役');
  });

  it('setMessage 已改为薄适配层并走统一出口', () => {
    assert.ok(eventsPageSrc.includes("import { toast } from '@/components/Toast'"), '应 import 统一出口');
    assert.ok(/const setMessage = useCallback/.test(eventsPageSrc), '应保留 setMessage 调用面（13 处调用点不必逐个改）');
    assert.ok(eventsPageSrc.includes('toast.push('), '适配层应调 toast.push');
  });

  it('★ 事件详情页所有提示一律 2s 自动关闭（用户 2026-12-09 拍板，不常驻）', () => {
    const block = eventsPageSrc.slice(eventsPageSrc.indexOf('const setMessage = useCallback'), eventsPageSrc.indexOf('const setMessage = useCallback') + 800);
    assert.ok(
      /tone === 'err' \? 'danger' : 'success'/.test(block),
      'ok→success / err→danger 的档位映射必须集中在一处',
    );
    assert.ok(block.includes('autoDismiss: true'), '本页提示一律自动关闭（不常驻）');
    assert.ok(block.includes('durationMs: EVENTS_TOAST_MS'), '必须用 durationMs 覆盖档位默认时长');
    assert.ok(eventsPageSrc.includes('const EVENTS_TOAST_MS = 2000;'), '本页统一 2s');
    // 反向锁：不得残留本页的常驻写法
    assert.ok(!/toast\.push\(\{[^}]*autoDismiss: false/.test(eventsPageSrc), '事件详情页不得有常驻提示');
  });

  it('「正在启动分析」保留且 2s 自动关闭；「正在启动沉淀」已移除', () => {
    // 2026-12-09 用户要求：点「AI 沉淀」不弹「正在启动沉淀…」。
    // 理由：沉淀卡有 `onNotify` 会立刻给**真实结果**（「已有沉淀在进行中」/「已开始沉淀」/失败原因），
    // 先弹一条猜的"正在启动"只会与它叠成两条。
    // 注释里会提及该文案（留档说明为何移除），故只断言「不再被渲染」
    const noComments = eventsPageSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.ok(!noComments.includes('正在启动沉淀'), '「正在启动沉淀」应已移除（真实结果反馈已覆盖）');
    // 分析卡没有 onNotify（失败在卡片内 setStartError 显示），故「正在启动分析」是唯一即时反馈，保留。
    const idx = eventsPageSrc.indexOf('正在启动分析…');
    assert.ok(idx > 0, '「正在启动分析」应保留（分析卡无 onNotify 真实反馈）');
    const around = eventsPageSrc.slice(Math.max(0, idx - 300), idx + 200);
    assert.ok(around.includes('durationMs: EVENTS_TOAST_MS'), '「正在启动分析」必须 2s 自动关闭');
  });

  it('durationMs 可覆盖档位默认时长（不改全站档位）', () => {
    assert.equal(dismissDelayMs({ tone: 'danger', autoDismiss: true, durationMs: 2000 }), 2000, '传了 durationMs 就覆盖');
    assert.equal(dismissDelayMs({ tone: 'danger', autoDismiss: true }), TONE_DURATION_MS.danger, '不传走档位默认');
    assert.equal(dismissDelayMs({ tone: 'danger', autoDismiss: false, durationMs: 2000 }), null, '常驻档忽略 durationMs');
    assert.equal(dismissDelayMs({ tone: 'danger', autoDismiss: true, durationMs: 0 }), TONE_DURATION_MS.danger, '非法值退回档位默认');
  });

  it('★ 不显示「常驻 · 需手动关闭」文案标记（用户 2026-12-09 要求）', () => {
    // 注释里会提及该文案（留档说明为何移除），故只断言「不再被渲染」
    const noComments = toastSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.ok(!noComments.includes('常驻 · 需手动关闭'), '常驻标记文案是多余噪音，靠「无倒计时条 + 有 ✕」辨识');
    assert.ok(!noComments.includes('ki-toast__pin'), 'pin 标记不应再渲染');
    assert.ok(!iconsSrc.includes('pin:'), 'pin 图标应已移除（无使用方）');
  });
});
