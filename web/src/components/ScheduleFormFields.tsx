/**
 * ScheduleFormFields.tsx —— 定时同步表单（2026-12-14 从 `DatasourceScheduleFields` 抽出）
 *
 * 为什么抽公共件：同一套「启用开关 + 周期/指定时间 + 日历面板 + 重复」出现在两处 ——
 *   ① 数据源行内编辑（导入同步）；② 「AI 资源」的目录同步计划。
 * 两处各写一份的话，`DateTimePicker` 的接入方式（隐藏原生弹层、自建面板）与校验文案必然漂移。
 *
 * 边界：只负责**表单本身**（开关 / 模式 / 间隔 / 时间 / 重复 / 校验提示）；
 * 数据源特有的「下次运行 / 上次自动 / 连续失败」元信息留在 `DatasourceScheduleFields`。
 */
import { useRef } from 'react';
import {
  switchScheduleMode,
  UNIT_LABEL,
  validateScheduleForm,
  type ScheduleFormState,
} from '@/lib/datasourceSchedule';
import { DateTimePicker } from './DateTimePicker';

export interface ScheduleFormFieldsProps {
  form: ScheduleFormState;
  onChange: (next: Partial<ScheduleFormState>) => void;
  /** 开关的可见标签与无障碍名（默认「自动同步」） */
  switchLabel?: string;
  /** 关闭态说明（不同场景口径不同：数据源「手动同步仍受冷却限制」/ 目录同步「不自动 pull」） */
  offNote?: string;
  disabled?: boolean;
  /** 隐藏「启用开关」行（调用方自己放开关时用） */
  hideSwitch?: boolean;
}

export function ScheduleFormFields({
  form,
  onChange,
  switchLabel = '自动同步',
  offNote = '关闭后不再自动同步。',
  disabled = false,
  hideSwitch = false,
}: ScheduleFormFieldsProps): JSX.Element {
  const validation = validateScheduleForm(form);
  // 字段下方说明：默认是引导语气（灰字）。只有「填了但不合法」才转告警色。
  /*
   * 两种模式都必须有提示行：否则「周期 → 指定时间」时提示行消失，
   * 弹窗高度会跟着跳一下（与字段区的 min-height 一起保证零抖动）。
   */
  const tipMessage = validation.ok
    ? (form.mode === 'interval'
      ? '间隔范围 1 分钟 ~ 365 天'
      : (form.repeat === 'daily' ? '每天在设定时间自动执行' : '仅在设定时间执行一次'))
    : (validation.message ?? null);
  const tipWarn = !validation.ok && !(form.mode === 'at' && form.at === '');
  /**
   * 记录「哪个 at 值是切模式时自动填的」。切回周期时据此撤回，
   * 否则「点一下指定时间再点回来」会平白变成待保存。
   */
  const autoAtRef = useRef<string | null>(null);

  const changeMode = (nextMode: ScheduleFormState['mode']): void => {
    const { patch, autoAt } = switchScheduleMode(form, nextMode, { autoAt: autoAtRef.current });
    autoAtRef.current = autoAt;
    onChange(patch);
  };

  return (
    <>
      {!hideSwitch && (
        <div className="ki-ds-sched-row">
          <span className="ki-ds-sched-label">{switchLabel}</span>
          <div className="ki-ds-sched-control">
            <button
              type="button"
              className={`ki-switch${form.enabled ? ' ki-switch--on' : ''}`}
              role="switch"
              aria-checked={form.enabled}
              aria-label={switchLabel}
              disabled={disabled}
              onClick={() => onChange({ enabled: !form.enabled })}
            >
              <span className="ki-switch__knob" />
            </button>
            <span className="ki-ds-sched-hint">{form.enabled ? '已开启' : '默认关闭'}</span>
          </div>
        </div>
      )}

      {form.enabled ? (
        <div className="ki-ds-sched-panel">
          <span className="ki-ds-sched-panel__title">同步设置</span>

          <div className="ki-ds-sched-row">
            <span className="ki-ds-sched-label">模式</span>
            <div className="ki-ds-sched-control">
              <div className="ki-ds-sched-seg" role="group" aria-label="同步模式">
                <button
                  type="button"
                  aria-pressed={form.mode === 'interval'}
                  disabled={disabled}
                  onClick={() => changeMode('interval')}
                >周期</button>
                <button
                  type="button"
                  aria-pressed={form.mode === 'at'}
                  disabled={disabled}
                  onClick={() => changeMode('at')}
                >指定时间</button>
              </div>
            </div>
          </div>

          {/*
           * 不套「固定高度」容器：`ki-ds-sched-fields` 从未在 ki.css 里定义过规则，
           * 补 min-height 又会在**常用的周期模式**下留 50px 空洞；两种模式行数不同，
           * 弹窗高度随之变化是可接受的（原来就没有零抖动实现）。
           */}
          {form.mode === 'interval' ? (
            <div className="ki-ds-sched-row">
              <span className="ki-ds-sched-label">每隔</span>
              <div className="ki-ds-sched-control ki-ds-sched-inline">
                <input
                  type="number"
                  min={1}
                  step={1}
                  className="ki-form-input ki-ds-sched-number"
                  value={form.intervalValue}
                  aria-label="间隔数值"
                  disabled={disabled}
                  onChange={(event) => onChange({ intervalValue: event.target.value })}
                />
                <select
                  className="ki-form-select ki-ds-sched-unit"
                  value={form.intervalUnit}
                  aria-label="间隔单位"
                  disabled={disabled}
                  onChange={(event) => onChange({ intervalUnit: event.target.value as ScheduleFormState['intervalUnit'] })}
                >
                  <option value="minute">{UNIT_LABEL.minute}</option>
                  <option value="hour">{UNIT_LABEL.hour}</option>
                  <option value="day">{UNIT_LABEL.day}</option>
                </select>
              </div>
            </div>
          ) : (
            <>
              <div className="ki-ds-sched-row">
                <span className="ki-ds-sched-label">时间</span>
                <div className="ki-ds-sched-control">
                  {/* 自建面板：原生日历弹层由浏览器绘制、边框无法样式化（白块糊在白弹窗上） */}
                  <DateTimePicker
                    value={form.at}
                    onChange={(next) => onChange({ at: next })}
                    ariaLabel="执行时间"
                    disabled={disabled}
                  />
                </div>
              </div>
              <div className="ki-ds-sched-row">
                <span className="ki-ds-sched-label">重复</span>
                <div className="ki-ds-sched-control">
                  <div className="ki-ds-sched-seg" role="group" aria-label="重复">
                    <button
                      type="button"
                      aria-pressed={form.repeat === 'once'}
                      disabled={disabled}
                      onClick={() => onChange({ repeat: 'once' })}
                    >仅一次</button>
                    <button
                      type="button"
                      aria-pressed={form.repeat === 'daily'}
                      disabled={disabled}
                      onClick={() => onChange({ repeat: 'daily' })}
                    >每天</button>
                  </div>
                </div>
              </div>
            </>
          )}

          {tipMessage ? (
            <p
              className={`ki-ds-sched-tip${tipWarn ? ' ki-ds-sched-tip--warn' : ''}`}
              role={tipWarn ? 'alert' : undefined}
            >{tipMessage}</p>
          ) : null}
        </div>
      ) : (
        <p className="ki-ds-sched-offnote">{offNote}</p>
      )}
    </>
  );
}
