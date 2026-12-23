/**
 * 删除事件的计划确认弹窗（REQ-20261207-001 · Q5）
 *
 * 为什么必须有这一屏：改造前页面删除**写死** `docAction="wiki"`，等于无论文档是什么
 * 可见性都改成长期保留 —— 用户完全看不见"删这个事件会连带删哪些文档"。
 * 现在服务端按逐篇有效档位判定（可检索→保留、不可检索→进回收站），
 * 这个弹窗把它摊开给人看：三组各自的篇数与原因，确认后才真删。
 *
 * 三条刻意的取舍：
 *   1. **数据只来自服务端 `dryRun`**，前端不做二次计算 —— 预览与执行必须同源。
 *   2. **空组不渲染**（0 篇的「进回收站」列出来只会制造焦虑）。
 *   3. **`warnings` 单独一块**（如「N 篇还被其他事件引用」）：它不是错误、不该拦删除，
 *      但用户必须知道，所以放在按钮上方而不是折叠进某个角落。
 *
 * ⚠️ `members` 与 `refs` 是**两个独立数组**，各自可能含 retain/trash/unlink。
 *   分组必须按 (数组 × 动作) 交叉，不能只看数组 —— 早先一版把 `refs` 当成
 *   「仅解除引用」整体渲染，导致既有的「参考文档 · 保留 / 进回收站」两行重复出现。
 */

import type { DeletionPlanDto, DeletionPlanItemDto } from '@/api/governanceContract';

export interface DeleteEventPlanDialogProps {
  plan: DeletionPlanDto;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/** 一组文档（空组由调用方跳过，本组件不做判断以免两处口径） */
function PlanGroup(args: { title: string; hint?: string; items: DeletionPlanItemDto[] }) {
  return (
    <div className="gov-delplan__group">
      <div className="gov-delplan__group-head">
        {args.title}
        <span className="gov-delplan__count">{args.items.length} 篇</span>
        {args.hint ? <span className="gov-delplan__group-hint">{args.hint}</span> : null}
      </div>
      <ul className="gov-delplan__list">
        {args.items.map((it) => (
          <li key={`${it.group}\u0000${it.name}`} className="gov-delplan__item">
            <span className="gov-delplan__name" title={`${it.group}/${it.name}`}>{it.name}</span>
            {/*
             * reason 是服务端给的短句（「已指定为不可检索」/「当前阶段可检索」），
             * 它是用户唯一能核对「为什么这篇被删 / 被留」的依据，不能省。
             */}
            <span className="gov-delplan__reason">{it.reason}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function DeleteEventPlanDialog(props: DeleteEventPlanDialogProps): JSX.Element {
  const { plan, busy, onCancel, onConfirm } = props;
  const { retain, trash, unlink } = plan.summary;
  /* 兼容旧 daemon 预览未返回 block 字段：缺省按 0 计，避免 total 变 NaN */
  const block = plan.summary.block ?? 0;

  /** 按 (来源 × 动作) 取子集：members 与 refs 各自都可能出现四种动作 */
  const pick = (src: 'members' | 'refs', action: DeletionPlanItemDto['action']): DeletionPlanItemDto[] => (
    plan[src].filter((i) => i.action === action)
  );

  const memberRetain = pick('members', 'retain');
  const memberTrash = pick('members', 'trash');
  const memberBlocks = pick('members', 'block');
  const refRetain = pick('refs', 'retain');
  const refTrash = pick('refs', 'trash');
  const refBlocks = pick('refs', 'block');
  const refUnlink = pick('refs', 'unlink');

  const total = retain + trash + unlink + block;

  return (
    <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="gov-modal gov-modal--delplan">
        <div className="gov-modal__head gov-modal__head--stack">
          <div>删除事件 #{plan.event.shortId}「{plan.event.title}」</div>
          <div className="gov-hint">已关闭事件删除后不可恢复。文档按下表处理：</div>
        </div>
        <div className="gov-modal__body">
          {total === 0 ? (
            <div className="gov-empty">这个事件没有需要处理的文档，删除后事件记录与阶段日志一并清除。</div>
          ) : null}

          {memberRetain.length > 0 ? (
            <PlanGroup title="保留" hint="继续留在库里、可被检索" items={memberRetain} />
          ) : null}
          {memberBlocks.length > 0 ? (
            <PlanGroup
              title="转屏蔽"
              hint="进黑名单：检索与按名读取均不可见，仅人工在「分类 → 已屏蔽」解除；同名再写入将被拒"
              items={memberBlocks}
            />
          ) : null}
          {memberTrash.length > 0 ? (
            <PlanGroup title="进回收站" hint="7 天内可在回收站页恢复" items={memberTrash} />
          ) : null}
          {refRetain.length > 0 ? (
            <PlanGroup title="参考文档 · 转为普通文档" hint="正文保留，不再从属于本事件" items={refRetain} />
          ) : null}
          {refBlocks.length > 0 ? (
            <PlanGroup
              title="参考文档 · 转屏蔽"
              hint="进黑名单：检索与按名读取均不可见，仅人工在「分类 → 已屏蔽」解除"
              items={refBlocks}
            />
          ) : null}
          {refTrash.length > 0 ? (
            <PlanGroup title="参考文档 · 进回收站" hint="本事件上传且不可检索" items={refTrash} />
          ) : null}
          {refUnlink.length > 0 ? (
            <PlanGroup title="仅解除引用" hint="正文保留在库中，只去掉与本事件的关联" items={refUnlink} />
          ) : null}

          {plan.warnings.length > 0 ? (
            <div className="gov-delplan__warn">
              {plan.warnings.map((w, i) => (
                /* eslint-disable-next-line react/no-array-index-key -- 告警是纯文本、无稳定 id */
                <div key={i}>⚠ {w}</div>
              ))}
            </div>
          ) : null}
        </div>
        <div className="gov-modal__foot">
          <span className="gov-hint gov-delplan__sum">
            保留 {retain} · 进回收站 {trash}
            {block > 0 ? ` · 转屏蔽 ${block}` : ''}
            {unlink > 0 ? ` · 仅解除引用 ${unlink}` : ''}
          </span>
          <button className="gov-btn gov-btn--sm" disabled={busy} onClick={onCancel}>取消</button>
          <button className="gov-btn gov-btn--sm gov-btn--danger" disabled={busy} onClick={onConfirm}>
            {busy ? '删除中…' : '确认删除'}
          </button>
        </div>
      </div>
    </div>
  );
}
