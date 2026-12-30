/**
 * SessionMemoryFlowPreview.tsx —— 会话记忆「处理流程预览」浮层（只读演示，不写配置）
 *
 * 真源：《Codex 会话记忆流程预览与尽早投递界面设计》（REQ-20261230-001）与已确认原型
 * demo/memory-routes/index.html。按项目栈重写（React + 令牌化样式，`smp-flow-*`），不拷原型代码。
 *
 * 硬口径：
 *   · 预览态只在本浮层内生效：切档只改本地 state，不调 onMode、不写配置、不弹切换确认；
 *   · 「当前」标签只读调用方传入的已保存档位（`currentMode`，未知为 `null` 时不标），与预览档位无关；
 *   · 展示内容全部来自 `sessionMemoryFlow.ts` 的静态演示数据（mock），不请求任何接口；
 *   · 两处弹窗（流程预览 / 对比表）走 `useDialogA11y`：焦点陷阱、Esc 只关最上层、关闭后焦点回到入口；
 *     节点说明是**节点下方悬浮框**（非模态、不入焦点栈），展开时滚动到可见（窄屏底部节点不被裁）。
 */

import { useEffect, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';

import { Icon } from '@/components/icons';
import { useDialogA11y } from '@/lib/useDialogA11y';
import { CONSENT_MODES, type ConsentMode } from '@/lib/sessionConsent';
import {
  FLOW_COMPARE_ROWS,
  FLOW_PREVIEW,
  FLOW_ROUTES,
  FLOW_ROUTE_OFF_NOTES,
  FLOW_SCENARIOS,
  flowModes,
  flowPolicy,
  flowRouteEnabled,
  flowStory,
  flowTip,
} from '@/lib/sessionMemoryFlow';

function portal(content: JSX.Element): JSX.Element {
  // SSR（结构断言）没有 document：直接内联渲染，浏览器里才挂到 body
  return typeof document === 'undefined' ? content : createPortal(content, document.body);
}

function CompareTable(props: {
  activeMode: ConsentMode | null;
  onPickMode: (mode: ConsentMode) => void;
}): JSX.Element {
  const { activeMode, onPickMode } = props;
  return (
    <div className="smp-flow__scroll">
      <table className="smp-flow-table">
        <thead>
          <tr>
            <th scope="col">触发与行为</th>
            {CONSENT_MODES.map((meta) => (
              <th
                key={meta.key}
                scope="col"
                className={meta.key === activeMode ? 'is-active' : undefined}
                aria-current={meta.key === activeMode ? 'true' : undefined}
              >
                <button type="button" onClick={() => onPickMode(meta.key)}>
                  {meta.title}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {FLOW_COMPARE_ROWS.map((row) => (
            <tr key={row.name}>
              <th scope="row">{row.name}</th>
              {row.values.map((value, i) => (
                <td key={CONSENT_MODES[i].key} className={CONSENT_MODES[i].key === activeMode ? 'is-active' : undefined}>
                  {value}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CompareDialog(props: {
  activeMode: ConsentMode | null;
  onPickMode: (mode: ConsentMode) => void;
  onClose: () => void;
}): JSX.Element {
  const { activeMode, onPickMode, onClose } = props;
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useDialogA11y(ref, { onClose, initialFocusRef: closeRef });
  return portal(
    <div className="smp-flow-root smp-flow-root--nested">
      <div className="smp-flow__scrim" onClick={onClose} />
      <div
        ref={ref}
        className="smp-flow smp-flow--compare"
        role="dialog"
        aria-modal="true"
        aria-label={FLOW_PREVIEW.compareTitle}
      >
        <header className="smp-flow__head">
          <h3 className="smp-flow__title">{FLOW_PREVIEW.compareTitle}</h3>
          <button ref={closeRef} type="button" className="smp-flow__close" aria-label="关闭" onClick={onClose}>
            <Icon name="x" className="ki-icon ki-icon--sm" />
          </button>
        </header>
        <div className="smp-flow__body">
          <p className="smp-flow__lead">{FLOW_PREVIEW.compareLead}</p>
          <CompareTable activeMode={activeMode} onPickMode={onPickMode} />
          <small className="smp-flow__compare-note">{FLOW_PREVIEW.compareNote}</small>
        </div>
      </div>
    </div>,
  );
}

/** 从卡片标题旁「对比四种模式」独立打开的对比弹窗：点列头 = 进入该档流程预览 */
export interface SessionMemoryFlowCompareDialogProps {
  /** 高亮列（通常为已保存生效档位）；未知为 `null` 时不高亮任何列 */
  activeMode: ConsentMode | null;
  onPickMode: (mode: ConsentMode) => void;
  onClose: () => void;
}

export function SessionMemoryFlowCompareDialog(props: SessionMemoryFlowCompareDialogProps): JSX.Element {
  return <CompareDialog activeMode={props.activeMode} onPickMode={props.onPickMode} onClose={props.onClose} />;
}

export interface SessionMemoryFlowDialogProps {
  /** 打开时的预览档位（只影响预览，不写配置） */
  initialMode: ConsentMode;
  /** 已保存的生效档位：仅用于「当前」标签；未知为 `null` 时不标 */
  currentMode?: ConsentMode | null;
  onClose: () => void;
}

export function SessionMemoryFlowDialog(props: SessionMemoryFlowDialogProps): JSX.Element {
  const { initialMode, currentMode, onClose } = props;
  const [mode, setMode] = useState<ConsentMode>(initialMode);
  const [choice, setChoice] = useState(0);
  const [compare, setCompare] = useState(false);
  const [detail, setDetail] = useState<{ route: number; step: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  /** Esc：节点说明开着时先收说明，再关整个浮层（useDialogA11y 走 ref 读最新 onClose） */
  useDialogA11y(ref, {
    onClose: () => {
      if (detail) {
        setDetail(null);
        return;
      }
      onClose();
    },
    initialFocusRef: closeRef,
  });

  /** 点节点以外的空白处收起说明（点另一个节点由按钮自己切换） */
  useEffect(() => {
    if (!detail) return undefined;
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Element | null;
      if (target?.closest('.smp-flow__step')) return;
      setDetail(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [detail]);

  /** 切档后旧说明不再对应有效路线（键盘切档不走 pointerdown，需显式收掉） */
  useEffect(() => {
    setDetail(null);
  }, [mode]);

  /** 说明可能浮出滚动容器底部（窄屏底部节点）：展开时滚到可见 */
  useEffect(() => {
    if (!detail) return;
    bubbleRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [detail]);

  const modes = flowModes();
  const modeTitle = modes.find((m) => m.key === mode)?.title ?? '';
  const story = flowStory(mode, choice);
  const scenario = FLOW_SCENARIOS[choice];

  return portal(
    <div className="smp-flow-root">
      <div className="smp-flow__scrim" onClick={onClose} />
      <div ref={ref} className="smp-flow" role="dialog" aria-modal="true" aria-label={FLOW_PREVIEW.title}>
        <header className="smp-flow__head">
          <div className="smp-flow__head-main">
            <h3 className="smp-flow__title">
              <Icon name="workflow" className="ki-icon ki-icon--sm" />
              {FLOW_PREVIEW.title}
            </h3>
            <p className="smp-flow__subtitle">{FLOW_PREVIEW.subtitle}</p>
          </div>
          <span className="smp-flow__head-actions">
            <button
              type="button"
              className="ki-btn ki-btn--secondary ki-btn--small"
              onClick={() => setCompare(true)}
            >
              <Icon name="compare" className="ki-icon ki-icon--sm" />
              {FLOW_PREVIEW.compareAction}
            </button>
            <button ref={closeRef} type="button" className="smp-flow__close" aria-label="关闭" onClick={onClose}>
              <Icon name="x" className="ki-icon ki-icon--sm" />
            </button>
          </span>
        </header>

        <div className="smp-flow__body">
          <div className="smp-flow__grid">
            <aside className="smp-flow__panel smp-flow__aside">
              <h4 className="smp-flow__aside-title">{FLOW_PREVIEW.modeHeading}</h4>
              <div className="smp-flow__modes" role="group" aria-label={FLOW_PREVIEW.modeHeading}>
                {modes.map((m) => (
                  <button
                    key={m.key}
                    type="button"
                    className="smp-flow__mode"
                    aria-pressed={mode === m.key}
                    onClick={() => setMode(m.key)}
                  >
                    <span className="smp-flow__mode-ico">
                      <Icon name={m.icon} className="ki-icon ki-icon--sm" />
                    </span>
                    <span className="smp-flow__mode-body">
                      <strong>
                        {m.title}
                        {m.key === currentMode ? <em className="smp-flow__tag">{FLOW_PREVIEW.currentTag}</em> : null}
                      </strong>
                      <small>{m.note}</small>
                    </span>
                    {mode === m.key ? <Icon name="check" className="ki-icon ki-icon--sm smp-flow__mode-check" /> : null}
                  </button>
                ))}
              </div>
              <footer className="smp-flow__aside-foot">
                <Icon name="lock" className="ki-icon ki-icon--sm" />
                {FLOW_PREVIEW.readonlyNote}
              </footer>
            </aside>

            <section className="smp-flow__panel smp-flow__main" aria-label={`${modeTitle}模式`}>
              <div className="smp-flow__map-head">
                <h4>{modeTitle}模式</h4>
                <span className="smp-flow__policy">{flowPolicy(mode)}</span>
              </div>
              <div className="smp-flow__map">
                {FLOW_ROUTES.map((route, i) => {
                  const on = flowRouteEnabled(mode, i);
                  return (
                    <div
                      key={route.name}
                      className={`smp-flow__route smp-flow__route--${route.tone}${on ? '' : ' is-off'}`}
                    >
                      <div className="smp-flow__route-meta">
                        <h4>{route.name}</h4>
                        <div className="smp-flow__route-type">
                          <Icon name={on ? route.icon : 'pause'} className="ki-icon ki-icon--sm" />
                          {on ? route.cadence : '未启用'}
                        </div>
                      </div>
                      <div className="smp-flow__track">
                        {route.steps.map((step, j) => {
                          const open = detail?.route === i && detail?.step === j;
                          const bubbleId = `smp-flow-bubble-${i}-${j}`;
                          return (
                            <div key={step.label} className="smp-flow__step">
                              <button
                                type="button"
                                className="smp-flow__stop"
                                disabled={!on}
                                aria-expanded={open}
                                aria-controls={open ? bubbleId : undefined}
                                aria-describedby={open ? bubbleId : undefined}
                                onClick={() =>
                                  setDetail((prev) =>
                                    prev && prev.route === i && prev.step === j ? null : { route: i, step: j },
                                  )
                                }
                              >
                                <span>
                                  <Icon name={step.icon} className="ki-icon" />
                                </span>
                                {step.label}
                              </button>
                              {open ? (
                                <div ref={bubbleRef} id={bubbleId} className="smp-flow__bubble" role="note">
                                  <b>
                                    {route.name} · {step.label}
                                  </b>
                                  <p>{step.detail}</p>
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                      <div className="smp-flow__dest">
                        <Icon name={on ? ['bolt', 'clock', 'database'][i] : 'pause'} className="ki-icon ki-icon--sm" />
                        {on ? route.end : '不执行'}
                        <small>{on ? route.outcome : FLOW_ROUTE_OFF_NOTES[i]}</small>
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="smp-flow__note">
                <Icon name="info" className="ki-icon ki-icon--sm" />
                <span>{flowTip(mode)}</span>
              </div>
            </section>
          </div>

          <section className="smp-flow__panel smp-flow__sample">
            <div className="smp-flow__sample-head">
              <h4>
                <Icon name="chat" className="ki-icon ki-icon--sm" />
                {FLOW_PREVIEW.sampleTitle}
              </h4>
              <small>{FLOW_PREVIEW.sampleHint}</small>
            </div>
            <div className="smp-flow__choices" role="group" aria-label="模拟操作">
              {FLOW_SCENARIOS.map((s, i) => (
                <button key={s.action} type="button" aria-pressed={choice === i} onClick={() => setChoice(i)}>
                  {s.action}
                </button>
              ))}
            </div>
            <div className="smp-flow__story" aria-live="polite">
              <article>
                <small>{FLOW_PREVIEW.storyLabels[0]}</small>
                <b>{scenario.input}</b>
                <p>{scenario.before}</p>
              </article>
              <Icon name="arrow" className="ki-icon smp-flow__story-arrow" />
              <article>
                <small>{FLOW_PREVIEW.storyLabels[1]}</small>
                <b>{story.process[0]}</b>
                <p>{story.process[1]}</p>
              </article>
              <Icon name="arrow" className="ki-icon smp-flow__story-arrow" />
              <article>
                <small>{FLOW_PREVIEW.storyLabels[2]}</small>
                <b>{story.result[0]}</b>
                <p>{story.result[1]}</p>
              </article>
            </div>
          </section>
        </div>
      </div>

      {compare ? (
        <CompareDialog
          activeMode={mode}
          onPickMode={(picked) => {
            setMode(picked);
            setCompare(false);
          }}
          onClose={() => setCompare(false)}
        />
      ) : null}
    </div>,
  );
}
