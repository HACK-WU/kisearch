/**
 * 对话图片 · 页内放大预览（REQ-20261215-001）
 *
 * 用户口径：已发送图片点击后不再新开浏览器标签页，在当前页放大展示；
 * 点击图片以外的任意区域关闭（点图片本身不关闭），Esc 也可关闭。
 *
 * 守卫不变量：
 *  1. 缩略图入口移除 `target="_blank"`，改为页内触发 button（保留可聚焦 / 可键盘触发与可读名称）；
 *  2. 放大层 portal 到 body（避免被 .ki-chat-panel__body 滚动容器裁剪）、全屏 fixed 遮罩、
 *     层级高于现有全部模态；仅在点击遮罩自身时关闭（点图片本身不关闭）；
 *  3. 图片加载失败给可读提示（pointer-events:none）且仍可点空白 / Esc 关闭，不空遮罩卡死；
 *  4. 关闭出口统一（点遮罩 / Esc 捕获）并异步还原焦点到原缩略图；隐藏 / 切 scope / 切会话清状态；
 *  5. 预览状态 / ref / effect 必须在 ChatPanel `if (!open) return null` 早退之前
 *     （历史两度复发：早退后加 hook → React #310 点开对话整页白屏）；
 *  6. 待发图片行（ki-chat-imgbar）保持不可点击放大；
 *  7. CSS：缩略图按钮 reset；放大图只给 max-width / max-height 保持比例；遮罩 z-index > 1300。
 *
 * 源码守卫（纯 CSS / TSX 契约断言，与 chat-ref-preview.test.mjs 同口径）。
 * 运行：cd web && npm test
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const panel = fs.readFileSync(path.join(webRoot, 'src/chat/ChatPanel.tsx'), 'utf8');
const css = fs.readFileSync(path.join(webRoot, 'src/styles/ki.css'), 'utf8');

/** 取一条 CSS 规则块的内容（选择器需整行匹配，避免命中选择器列表里的子串） */
function ruleBody(selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp(`(?:^|\\n)${esc}\\s*\\{([^}]*)\\}`));
  assert.ok(m, `未找到 CSS 规则：${selector}`);
  return m[1];
}

/** 取块内某个声明的值（`null` 表示未声明） */
function prop(body, name) {
  const m = body.match(new RegExp(`(?:^|[\\s;])${name}\\s*:\\s*([^;]+);`));
  return m ? m[1].trim() : null;
}

/** 截取一段源码（从 startMark 到其后第一个 endMark） */
function sliceBetween(src, startMark, endMark) {
  const s = src.indexOf(startMark);
  assert.ok(s >= 0, `未找到起点：${startMark}`);
  const e = src.indexOf(endMark, s + startMark.length);
  assert.ok(e > s, `未找到终点：${endMark}`);
  return src.slice(s, e);
}

describe('对话图片 · 页内放大预览', () => {
  it('缩略图入口移除新开标签页，改为页内预览触发按钮', () => {
    const block = sliceBetween(panel, '<div className="ki-chat-msg__imgs">', '</div>');
    assert.doesNotMatch(block, /target="_blank"/, '缩略图不得再新开标签页');
    assert.doesNotMatch(block, /\bhref=/, '缩略图不再是链接入口');
    assert.match(block, /<button[\s\S]*?type="button"/, '入口应为 button（可聚焦、可键盘触发）');
    assert.match(block, /aria-label="放大查看图片"/, '入口需有可读名称');
    assert.match(
      block,
      /onClick=\{\(e\) => onPreviewImage\(conversationImageUrl\(convId, img\.id\), e\.currentTarget\)\}/,
      '点击缩略图应交给页内预览（带触发元素供关闭后还原焦点）',
    );
    assert.match(block, /<img src=\{conversationImageUrl\(convId, img\.id\)\} alt="" loading="lazy" \/>/);
    assert.doesNotMatch(panel, /target="_blank"/, '对话面板不应再有任何新开标签页的图片入口');
    assert.doesNotMatch(panel, /title="点击查看原图"/, '旧的原图标题文案应同步移除');
  });

  it('待发图片行（ki-chat-imgbar）不接入放大预览', () => {
    const imgbar = sliceBetween(panel, 'className="ki-chat-imgbar"', 'ki-chat-imgbar__count');
    assert.doesNotMatch(imgbar, /onPreviewImage/, '待发缩略图行保持不可点击放大（仅删除按钮可交互）');
  });

  it('放大层：portal 到 body、全屏遮罩、点空白关闭且点图不关闭', () => {
    const lb = sliceBetween(panel, 'function ImageLightbox(', 'document.body,');
    assert.match(lb, /return createPortal\(/, '遮罩必须 portal 到 body，避免被滚动容器裁剪/层叠上下文影响');
    assert.match(lb, /className="ki-image-lightbox"/);
    assert.match(lb, /role="dialog"/);
    assert.match(lb, /aria-modal="true"/);
    assert.match(lb, /aria-label="图片预览"/);
    assert.match(lb, /tabIndex=\{-1\}/);
    assert.match(
      lb,
      /onClick=\{\(e\) => \{\s*e\.stopPropagation\(\);\s*if \(e\.target === e\.currentTarget\) onClose\(\);\s*\}\}/,
      '只有点击遮罩自身（图片以外）才关闭；点图片本身不关闭',
    );
    assert.match(lb, /src=\{url\}/);
    assert.match(lb, /draggable=\{false\}/);
    assert.match(lb, /rootRef\.current\?\.focus\(\)/, '打开后焦点进入放大层');
    assert.match(lb, /if \(e\.key !== 'Tab'\) return;/, '截住 Tab，避免焦点落到遮罩后方控件');
  });

  it('加载失败给可读提示且仍可关闭（不出现空遮罩卡死）', () => {
    const lb = sliceBetween(panel, 'function ImageLightbox(', 'document.body,');
    assert.match(lb, /onError=\{\(\) => setFailed\(true\)\}/);
    assert.match(lb, /图片加载失败，点击空白处关闭/);
    assert.equal(prop(ruleBody('.ki-image-lightbox__error'), 'pointer-events'), 'none',
      '失败提示不能拦截点击，否则点提示处关不掉');
  });

  it('关闭出口：点遮罩 / Esc 捕获共用 closeImagePreview，并异步还原焦点到缩略图', () => {
    const closeFn = sliceBetween(panel, 'const closeImagePreview = useCallback(', '}, []);');
    assert.ok(closeFn.indexOf('setPreviewImage(null)') >= 0, '关闭必须清空预览状态');
    assert.ok(
      closeFn.indexOf('setPreviewImage(null)') < closeFn.indexOf('trigger.focus()'),
      '必须先卸遮罩再还原焦点',
    );
    assert.match(closeFn, /previewTriggerRef\.current = null/);
    assert.match(closeFn, /window\.setTimeout\(/, '焦点还原放到下一拍（等遮罩卸载后再聚焦）');
    assert.match(panel, /window\.addEventListener\('keydown', onKey, true\)/,
      'Esc 必须在捕获阶段接住（避免同一次 Esc 又触发其它返回逻辑）');
    const esc = sliceBetween(panel, 'if (!previewImage) return undefined;', '}, [previewImage, closeImagePreview]);');
    assert.match(esc, /if \(e\.key !== 'Escape'\) return;/);
    assert.match(esc, /e\.stopPropagation\(\);\s*closeImagePreview\(\);/);
  });

  it('面板隐藏 / 切 scope / 切会话 / 路由离开清掉预览（状态不残留）', () => {
    assert.match(
      panel,
      /useEffect\(\(\) => \{\s*previewTriggerRef\.current = null;\s*setPreviewImage\(null\);\s*\}, \[open, scope, state\.activeConvId, routePathname\]\)/,
      '隐藏面板 / 切换 scope、会话或路由时必须清掉旧预览且不把焦点拉回已隐藏入口',
    );
  });

  it('预览状态 / ref / effect 位于 ChatPanel 早退之前（防 React #310 白屏复发）', () => {
    const panelFn = sliceBetween(panel, 'export function ChatPanel(', '\nfunction ImageLightbox(');
    const early = panelFn.indexOf('if (!open) return null;');
    assert.ok(early > 0, 'ChatPanel 应保留早退');
    for (const mark of [
      'const [previewImage, setPreviewImage]',
      'const previewTriggerRef = useRef',
      'const openImagePreview = useCallback',
      'const closeImagePreview = useCallback',
      '}, [open, scope, state.activeConvId, routePathname]);',
    ]) {
      const at = panelFn.indexOf(mark);
      assert.ok(at > 0, `未找到 ${mark}`);
      assert.ok(at < early, `${mark} 必须写在 if (!open) return null 早退之前（Rules of Hooks）`);
    }
  });

  it('CSS：缩略图按钮 reset + 遮罩层级高于现有模态 + 放大图等比适配视口', () => {
    const btn = ruleBody('.ki-chat-msg__imgs button');
    assert.equal(prop(btn, 'padding'), '0');
    assert.equal(prop(btn, 'border'), '0');
    assert.equal(prop(btn, 'background'), 'none');
    assert.equal(prop(btn, 'cursor'), 'zoom-in');
    assert.doesNotMatch(css, /\.ki-chat-msg__imgs a\s*\{/, '旧链接样式应随入口替换移除');

    const mask = ruleBody('.ki-image-lightbox');
    assert.equal(prop(mask, 'position'), 'fixed');
    assert.equal(prop(mask, 'inset'), '0');
    const z = Number(prop(mask, 'z-index'));
    assert.ok(Number.isFinite(z) && z > 1300, 'z-index 必须高于现有最高模态（1300）');

    const img = ruleBody('.ki-image-lightbox__img');
    assert.match(prop(img, 'max-width'), /100vw\s*-\s*32px/, '放大图宽度需适配视口');
    assert.match(prop(img, 'max-height'), /100vh\s*-\s*32px/, '放大图高度需适配视口');
    assert.equal(prop(img, 'width'), 'auto');
    assert.equal(prop(img, 'height'), 'auto');
    assert.equal(prop(img, 'object-fit'), 'contain');
    assert.equal(prop(img, 'cursor'), 'default', '图片本身不关闭 → 不显示可点关闭的 cursor');
  });
});
