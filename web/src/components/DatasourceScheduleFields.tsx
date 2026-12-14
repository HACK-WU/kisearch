/**
 * 定时同步表单体（2026-10-30 从 DatasourceScheduleDialog 抽出）：
 * 「启用开关 + 周期/指定时间 + 元信息」。开关是启用状态的唯一入口（关闭时隐藏设置区并给出说明）。
 *
 * 2026-12-14：表单部分抽到公共件 `ScheduleFormFields`（「AI 资源」的目录同步计划复用同一套），
 * 本文件只保留**数据源特有**的元信息（下次运行 / 上次自动 / 连续失败）与调度禁用横幅。
 *
 * ★ 使用者只有 `DatasourceEditDialog`：原独立定时弹窗（`DatasourceScheduleDialog`）已于同日删除
 *   —— 定时设置收敛为「行内编辑」一个入口（含目录不可读的 missing 行，它也只能从页面移除登记）。
 */
import type { DataSourceScheduleView } from '@/api/httpApi';
import { formatDateTime, SYNC_STATE_LABEL, type ScheduleFormState } from '@/lib/datasourceSchedule';
import { ScheduleFormFields } from './ScheduleFormFields';

export interface DatasourceScheduleFieldsProps {
  form: ScheduleFormState;
  onChange: (next: Partial<ScheduleFormState>) => void;
  schedule?: DataSourceScheduleView | null;
  schedulerDisabled?: boolean;
  /** 表单相对基准是否已改动：改动后「下次运行」就不准了，需要就地声明 */
  dirty?: boolean;
}

export function DatasourceScheduleFields({
  form,
  onChange,
  schedule,
  schedulerDisabled,
  dirty,
}: DatasourceScheduleFieldsProps): JSX.Element {
  const lastAuto = schedule?.lastAutoAt
    ? `${formatDateTime(schedule.lastAutoAt)}${schedule.lastAutoState ? ` · ${SYNC_STATE_LABEL[schedule.lastAutoState] ?? schedule.lastAutoState}` : ''}`
    : '—';

  return (
    <>
      {schedulerDisabled ? (
        <div className="ki-ds-sched-warn" role="status">
          服务端已禁用调度（KI_DISABLE_DATASOURCE_SCHEDULER=1），保存后不会自动执行。
        </div>
      ) : null}

      <ScheduleFormFields
        form={form}
        onChange={onChange}
        offNote="关闭后不再自动同步；手动同步仍受 30 分钟冷却限制，已有文档不受影响。"
      />

      {form.enabled ? (
        <div className="ki-ds-sched-meta">
          <div className="ki-ds-sched-meta__card">
            {/* 「重算后」是内部说法：这里显示的是**保存前**服务端下发的值，不会随表单实时重算 */}
            <span className="ki-ds-sched-meta__label">下次运行</span>
            <span className={`ki-ds-sched-meta__value${dirty && schedule?.nextRunAt ? ' ki-ds-sched-meta__value--muted' : ''}`}>
              {schedule?.nextRunAt ? formatDateTime(schedule.nextRunAt) : '—'}
            </span>
            {dirty ? <span className="ki-ds-sched-meta__flag">保存后更新</span> : null}
          </div>
          <div className="ki-ds-sched-meta__card">
            <span className="ki-ds-sched-meta__label">上次自动</span>
            <span className="ki-ds-sched-meta__value">{lastAuto}</span>
          </div>
          {schedule && schedule.consecutiveFailures >= 3 ? (
            <div className="ki-ds-sched-warn-line">
              连续失败 {schedule.consecutiveFailures} 次 · 下个周期仍会尝试
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
