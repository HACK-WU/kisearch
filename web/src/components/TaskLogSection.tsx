/**
 * TaskLogSection —— 「原因与日志」卡片（任务详情 / 数据源详情共用）
 *
 * ═══ 为什么要抽这个组件（REQ-20261202-001 / REQ-02）═══
 * 同一张日志卡此前只长在 `TasksPage` 的 JSX 里。数据源详情要展示**完全相同**的卡片，
 * 若照抄一遍，两处会各自演化（改一个文案要改两次、复制失败的兜底只在一处修）。
 * 因此把它收敛为公共组件：结构、按钮、复制反馈只有一份。
 *
 * ★ 本组件**只认模型，不认数据来源**：
 *   入参是 `TaskLogSection`（`lib/taskDetailModel.ts` 的既有类型），
 *   不认识 `TaskRecord`、也不认识数据源的 `lastSync`。两者的差异全部由各自的
 *   「模型构造器」消化（`buildLogSection` / `buildDataSourceLogSection`）。
 *   这条边界是"抽象而非 copy"的落点 —— 一旦让组件去读 lastSync，
 *   就等于把两套数据的字段差异搬进视图层，抽象立刻退化成分支堆。
 *
 * ★ 样式零新增：正文/动作行复用 `.ki-task-log__*`（`styles/ki.css`），
 *   这些类名本身不含"任务"语义，数据源侧沿用即可。
 */
import { useState, type JSX } from 'react';
import { DetailSection } from '@/components/DetailDrawer';
import { DetailParams } from '@/components/DetailParts';
import { Notice } from '@/components/Notice';
import { copyText } from '@/lib/clipboard';
import type { TaskLogSection as TaskLogSectionModel } from '@/lib/taskDetailModel';

type CopyKey = 'cmd' | 'log';

export interface TaskLogSectionProps {
  /** 由模型层产出的展示模型（任务 / 数据源同构） */
  section: TaskLogSectionModel;
  /** 「重新读取日志」的重新拉取动作（两处各自注入自己的 query.refetch） */
  onRefetch: () => void;
}

export function TaskLogSection({ section, onRefetch }: TaskLogSectionProps): JSX.Element | null {
  /**
   * 复制反馈只在**内容未变**时保留：数据源详情里点列表另一行时抽屉不卸载（同一实例换了
   * section），若只按 key 判断，「已复制日志」会跨 scope 残留，用户会以为剪贴板里是当前
   * 这个数据源的日志。因此把被复制的文本一起存进 state，与当前文本比对。
   */
  const [copyState, setCopyState] = useState<{ key: CopyKey; target: string; ok: boolean } | null>(null);

  const doCopy = async (key: CopyKey, text: string): Promise<void> => {
    let ok = true;
    try {
      await copyText(text);
    } catch {
      ok = false; // 剪贴板不可用（非 https / 权限拒绝）：文本本身可见可手选
    }
    setCopyState({ key, target: text, ok });
  };

  const copied = (key: CopyKey, text: string): boolean =>
    copyState !== null && copyState.ok && copyState.key === key && copyState.target === text;

  const failedCopy = copyState !== null
    && !copyState.ok
    && copyState.target === (copyState.key === 'cmd' ? section.command : section.copyText);

  // 成功任务整区不渲染（没有待查的事，避免噪音）
  if (!section.visible) return null;

  return (
    <DetailSection
      material="data"
      title={section.title}
      hint={section.metaRows.find((row) => row.label === '错误码')?.value}
    >
      {section.metaRows.length > 0 ? <DetailParams rows={section.metaRows} /> : null}
      {section.body.kind === 'loading' ? <p className="ki-task-muted">正在读取运行日志…</p> : null}
      {section.body.kind === 'empty' || section.body.kind === 'error' ? (
        <Notice tone={section.body.kind === 'error' ? 'warn' : 'info'}>
          {section.body.notice}
        </Notice>
      ) : null}
      {section.body.kind === 'lines' ? (
        <>
          <p className="ki-task-muted ki-task-log__meta">
            共 {section.body.total} 行{section.body.rotated ? '（更早的已滚动到 .log.1）' : ''}
          </p>
          <pre className="ki-task-log__lines">{section.body.lines.join('\n')}</pre>
        </>
      ) : null}
      <div className="ki-task-log__actions">
        {section.command ? (
          <button
            className="ki-btn ki-btn--secondary ki-btn--small"
            type="button"
            onClick={() => void doCopy('cmd', section.command!)}
          >
            {copied('cmd', section.command!) ? '已复制命令' : '复制排查命令'}
          </button>
        ) : null}
        {section.copyText ? (
          <button
            className="ki-btn ki-btn--secondary ki-btn--small"
            type="button"
            onClick={() => void doCopy('log', section.copyText!)}
          >
            {copied('log', section.copyText!) ? '已复制日志' : '复制整段日志'}
          </button>
        ) : null}
        <button
          className="ki-btn ki-btn--secondary ki-btn--small"
          type="button"
          onClick={onRefetch}
        >
          重新读取日志
        </button>
      </div>
      {failedCopy ? (
        <p className="ki-task-muted">复制失败：请手动选择文本</p>
      ) : null}
    </DetailSection>
  );
}