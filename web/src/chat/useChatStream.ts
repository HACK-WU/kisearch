/**
 * useChatStream —— 流式对话 hook（SSE 事件 → store 状态）
 *
 * ═══ 职责边界 ═══
 * · 只做**事件 → 状态**的搬运与生命周期管理；**不含**检索/生成业务（那在后端）
 * · 是**唯一**允许 dispatch `stream*` 动作的地方（单写者，保证同一时刻一个活跃流）
 *
 * ═══ 通用语义契约 ═══
 * · 前置：`config.enabled === true` 且 `ackRequired === false`（否则调用方应阻塞发送）
 * · 后置：流结束后 store 的 `streaming.active === false`，内容已并入 `messages`
 * · 空值：`abort()` 在无活跃流时**静默无操作**（不抛错）
 * · 错误：HTTP 层错 → 写入消息的错误态并提示可重试（N4）
 * · 中止：`abort()` → 后端发 `aborted` 事件 → UI 标记「已中止」并**保留已生成部分**（N6）
 * · 并发：单写者 —— 新流开始前必须 abort 旧流（切会话 / 重新生成 / 编辑重发均适用）
 * · 副作用：网络请求；**不落盘**
 *
 * @see design/S03_前端对话面板与流式对话_DESIGN.md §9.1
 */

import { useCallback, useMemo, useRef } from 'react';
import { getConversation, streamEditMessage, streamMessage, streamRegenerate } from '@/api/chatApi';
import { DEGRADED_LABELS } from '@/api/chatContract';
import type { ChatEvent, ChatEventRef, ChatImageRef, ChatRef, ChatToolArgsDisplay, ChatToolResponse } from '@/api/chatContract';
import type { ChatStore, DegradedMark, ProgressStep } from './chatStore';

export interface ChatStreamApi {
  /**
   * 发消息（API-08）。
   *
   * @returns 是否收到 `done`（= 服务端已落盘）。**调用方据此决定能否"以服务端为准"重取**：
   *          为 `false`（error / aborted / 中断）时服务端内容可能缺失，重取会覆盖掉本地已渲染内容。
   *
   * @param skills `/` 斜杠点名的 skill id（2026-11-12；缺省 / 空数组不写进请求体）
   */
  send(convId: string, text: string, refs?: readonly ChatRef[], skills?: readonly string[], images?: readonly ChatImageRef[], eventRefs?: readonly ChatEventRef[]): Promise<boolean>;
  /** 重新生成（API-11，不新增 user 消息）；返回语义同 `send` */
  regenerate(convId: string): Promise<boolean>;
  /**
   * 编辑并重发（API-12，后端原子截断）；返回语义同 `send`。
   *
   * @param skills `undefined` = 保留原消息的 `/` 点名；数组（含空）= 覆盖（空 = 用户删掉了名称）
   */
  editAndResend(convId: string, msgId: string, text: string, skills?: readonly string[], images?: readonly ChatImageRef[]): Promise<boolean>;
  /**
   * 中止生成（N6：保留已生成部分并标记「已中止」）。
   *
   * @param convId 传 = 只停该会话（「停止」按钮 / 删除该会话）；不传 = 停全部
   *               （切 scope：跨库不续流；库级重置兜底）
   */
  abort(convId?: string): void;
  /** 是否存在活跃流。传 convId = 只看该会话；不传 = 任一活跃即 true */
  isStreaming(convId?: string): boolean;
}

/** 本轮生成失败的错误态（N4）：挂在当轮 assistant 气泡尾部 */
export interface StreamError {
  code: string;
  message: string;
  retryable: boolean;
  /** False means the request failed before server prep was confirmed. */
  accepted?: boolean;
}

/**
 * 会话级错误槽（模块级，按 convId 索引）。
 *
 * 为什么不做成组件 state：错误必须与"流式累积态"同生命周期 ——
 * 关闭面板若导致错误丢失，重开后用户会以为上一轮成功了（静默失败）。
 * 放在模块级 Map 保证面板隐藏/重开期间错误依然可见。
 */
const errorsByConv = new Map<string, StreamError>();

/**
 * 每个会话当前活跃流的 AbortController（模块级，**按会话分桶**）。
 *
 * ★ 为什么是模块级：ChatPanel 宽体变体（REQ-20261008-001）后同一 store 会被
 *   dock / page 两个组件实例同时挂载，二者的 `useChatStream` 各持一个实例级 ctrlRef
 *   —— 后果是 page 实例的「停止」停不掉 dock 实例发起的流（反之亦然）。
 *   提升为模块级后，任意实例的 `abort(convId)` 都能中止该会话的流。
 *
 * ★ 为什么按会话分桶（REQ-20261202-004）：原先是**单例**——任何一次 abort 都掐断
 *   "唯一那条流"，于是切会话必须 abort（否则流会被切走动作误杀）。用户要求多会话
 *   并发生成后，A 与 B 各持一条流，abort 必须精确到会话，否则停 B 会连带停 A。
 *   「谁有权收尾」由 store 的**该会话桶**的 `seq` 令牌把关（见 consume 的双层判定）。
 */
const activeCtrls = new Map<string, AbortController>();
/** 已被主动 abort 的流（模块级，理由同上）——区分"用户中止"与"网络中断"（N6 vs §5） */
const abortedCtrls = new Set<AbortController>();

/**
 * 消费 SSE 事件并更新 store。**事件分派规则见 `chatContract.ts` 的 `ChatEvent` 联合类型**。
 *
 * 实现要点（勿省）：
 * · `tool_start` / `tool_end` → `progress` 步骤（R11a 的"每一秒都有反馈"）
 * · `sources` → 挂到本轮 assistant 消息上（刷新后由后端落盘还原）
 * · `degraded` → 设置**可见**标记（N17，不得静默）
 * · `reasoning` → 只进内存态的 `reasoning` 字段（**不落盘**，D7）
 */
export function useChatStream(store: ChatStore): ChatStreamApi {
  /** 本实例发起的流的 ctrl —— 卸载时只中止"自己的"流（见下方卸载 effect 注释） */
  const myCtrlRef = useRef<AbortController | null>(null);
  /**
   * ★ 流序号令牌 —— **"谁有权收尾"的依据之一**（另一个是 store 里该会话桶的 `seq`）。
   *
   * 为什么必须有：`abort()` 只让**旧流**的读取中断，而旧流 `consume` 的 `finally`
   * 是**后续微/宏任务**才执行的（`dispatch` 同步改变不了它的触发时机；若旧流正卡在
   * `runKbSearch` 这类不接收 signal 的等待里，还会被显著推迟）。旧流 finally 里的
   * `streamEnd` 会把**新流**的桶重置（`messageId=null`），
   * 于是新流后续的 `content` 在收尾时被 `finalizeStream` 整段丢弃（实测：`messages: []`）。
   * 场景：检索进行中切会话 / 点重新生成。
   *
   * ★ 多会话并发下改为**全局单调递增**（REQ-20261202-004）：不同会话的令牌不会互相
   *   比较（比较只发生在同一桶内），用全局自增即可，无需 per-conv 计数器。
   *   ⚠️ 本 ref 只用于**生成**令牌；"谁有权收尾"**不得**再拿它比较
   *   （`seqRef.current === mySeq` 会让并发的另一条流把这条判成过期，见 `isCurrent`）。
   */
  const seqRef = useRef(0);

  /**
   * 卸载语义（2026-10-08 challenger 质疑修正，REQ-20261008-001）：
   *
   * **组件卸载不中止流**。`consume` 的读取循环（async 生成器）不受 React 卸载影响，
   * 会继续把事件 dispatch 进 AppShell 级 store —— 这是 N2「切路由不断流」的实现基础：
   * 独立页（page 实例）发起的生成，离开 /chat 后照旧推进，dock 面板或重进页面
   * 都能继续看到流式状态；旧语义（卸载即 abort，即使是"只 abort 本实例发起的"）
   * 会把 page 实例随路由卸载时其发起的流误杀。
   * 页面真正关闭（浏览器）时由浏览器断连兜底（后端按连接中断收尾），无需在此 abort。
   *
   * 注：myCtrlRef 不再驱动卸载清理，仅用于"本实例发起的流"的身份辨识（保留备查）。
   */

  /**
   * 消费一条事件流：事件 → store。
   *
   * ⚠️ **本函数不含 try/finally 之外的清理逻辑**：清理必须走 finally，
   * 否则"流中途抛错"会让 store 永久停在 `active: true`（UI 卡在"生成中"且无法再发送）。
   */
  const consume = useCallback(
    async (
      convId: string,
      ctrl: AbortController,
      makeStream: (signal: AbortSignal) => AsyncGenerator<ChatEvent>,
      mySeq: number,
      onMeta?: () => void,
      replacingId?: string,
      optimisticUserId?: string,
    ): Promise<boolean> => {
      let finishReason: string | undefined;
      let abortedEvent = false;
      /**
       * 是否收到 `done`（= 服务端**已落盘**）。
       *
       * ★ 调用方据此决定"能否以服务端为准重取"：`error` / `aborted` / 中断路径下服务端
       *   可能没有（或只有部分）新内容，此时重取会把刚渲染出来的回答**覆盖成旧的** ——
       *   用户会看到回答"凭空消失"且无任何提示。
       */
      let sawDone = false;

      /**
       * 本条流是否仍是"该会话的当前流"。
       *
       * ★ 判定里去掉了两条旧条件（REQ-20261202-004）：
       *   ① `activeConvId === convId` —— 原实现把"用户正在看这个会话"当成流存活的
       *      必要条件，于是切走即断，正是"切到 B，A 就停了"的核心成因；
       *   ② 实例级 `seqRef.current === mySeq` —— 那是**单流时代**的"本实例当前流"判定。
       *      多会话并发时 A、B 的令牌不同但都合法，一旦 B 开始就会把 A 判成过期流，
       *      导致 A 在 finally 里 `return false`、桶永远清不掉（单测实测：桶停在 active）。
       *
       * 只保留**该会话自己的桶令牌**：seq 全局单调递增，同一会话的新流必然拿到更大的
       * seq，故"桶里的 seq 还是我"就等价于"我没被同会话的新流取代"。
       */
      const isCurrent = () => store.getState().streamingByConv[convId]?.seq === mySeq;
      let sawTerminal = false;
      let sawMeta = false;
      let requestRejected = false;

      try {
        for await (const ev of makeStream(ctrl.signal)) {
          // Aborting fetch does not discard frames already decoded into the generator buffer.
          if (!isCurrent() || ctrl.signal.aborted) break;
          if (ev.type === 'meta') {
            sawMeta = true;
            onMeta?.();
            if (optimisticUserId && ev.userMessageId) {
              // ★ 只在"用户正在看这个会话"时改 messages（REQ-20261202-004）：
              //   `messages` 只装当前会话；后台会话（A）的 meta 到达时若照改，
              //   会把 B 里同名的乐观 id 错换成本轮真实 id —— 串台。
              //   后台会话这一侧不改也没关系：切回时 `openConversation` 会重取到真实 id。
              if (store.getState().activeConvId === convId) {
                store.dispatch({ type: 'setMessages', messages: store.getState().messages.map((m) =>
                  m.id === optimisticUserId ? { ...m, id: ev.userMessageId! } : m) });
              }
            }
            // Coordinate only the accepted optimistic user, never overwrite assistant/stream buffers.
            if (optimisticUserId && !ev.userMessageId) void getConversation(convId).then(({ conv }) => {
              // ★ 判据与 `isCurrent()` 同口径（REQ-20261202-004）：只认"该会话的桶令牌"。
              //   原先比 `seqRef.current !== mySeq`（单流时代的实例令牌）—— 并发时另一条流
              //   一开始就会把这次协调判成过期，乐观 user 的 id 永远对不上服务端。
              //   仍要求"用户正在看这个会话"：本协调要改 `messages`，改错会话就是串台。
              if (store.getState().streamingByConv[convId]?.seq !== mySeq) return;
              if (store.getState().activeConvId !== convId) return;
              const user = conv.messages.filter((m) => m.role === 'user').at(-1);
              if (!user) return;
              const messages = store.getState().messages;
              const idx = messages.findIndex((m) => m.id === optimisticUserId && m.content === user.content);
              if (idx >= 0) store.dispatch({ type: 'setMessages', messages: messages.map((m, i) => i === idx ? user : m) });
            }).catch(() => { /* Keep local content; a later reload can reconcile user ids. */ });
          }
          applyEvent(store, ev, convId, mySeq, replacingId);

          if (ev.type === 'done') {
            finishReason = ev.finishReason;
            sawDone = true;
          }
          if (ev.type === 'aborted') abortedEvent = true;
          // ★ 流内 `error` 事件必须落进错误槽（N4）。
          //   原先只被 `applyEvent` 当"无操作"丢弃 → `LLM_TIMEOUT` / `LLM_UPSTREAM_ERROR` /
          //   `CHAT_WRITE_FAILED` 等失败对用户**完全不可见**（错误槽只在 JS 异常路径被写）。
          if (ev.type === 'error') {
            errorsByConv.set(convId, {
              code: ev.code,
              message: ev.error,
              retryable: ev.retryable !== false,
              accepted: sawMeta,
            });
          }

          // `done` / `aborted` / `error` 是终态事件：收到即结束本轮
          if (ev.type === 'done' || ev.type === 'aborted' || ev.type === 'error') {
            sawTerminal = true;
            break;
          }
        }
        if (isCurrent() && !ctrl.signal.aborted && !sawTerminal) {
          errorsByConv.set(convId, { code: 'STREAM_INTERRUPTED', message: '连接中断，回答尚未保存，请重试', retryable: true, accepted: sawMeta });
        }
      } catch (err) {
        const status = (err as { status?: number })?.status;
        requestRejected = typeof status === 'number' && status >= 400 && status < 500;
        // §5 流中断：保留已渲染内容 + 标记「连接中断」+ 给重试入口（N4）
        if (isCurrent() && !ctrl.signal.aborted) {
          errorsByConv.set(convId, {
            code: 'STREAM_INTERRUPTED',
            message: err instanceof Error ? err.message : '连接中断，请重试',
            retryable: true,
            accepted: sawMeta,
          });
        }
      } finally {
        // 无论成功/失败/中止，都必须收尾（否则该会话的桶永久 active）
        const userAborted = abortedCtrls.has(ctrl);
        abortedCtrls.delete(ctrl);
        // ★ 只摘掉"自己这条"：同一会话可能已有新流接管（重新生成），别把新流的 ctrl 也删了
        if (activeCtrls.get(convId) === ctrl) activeCtrls.delete(convId);
        if (myCtrlRef.current === ctrl) myCtrlRef.current = null;

        // ★ 只有"该会话的当前流"有权收尾（**双层判定**，缺一不可）：
        //   ① hook 令牌：被新流取代的旧流在此返回，否则它的 streamEnd 会把**新流**的
        //      桶重置（messageId=null），新流后续 content 收尾时被整段丢弃。
        //   ② store 令牌：桶已被 `streamDrop`（切 scope / 删除会话）清掉时，
        //      这条流的收尾动作（含下面的 aborted 标记）不得再落到任何状态上。
        //   ⚠️ 这里**不含** `activeConvId === convId`：切走会话不影响本流收尾。
        const stillCurrent = isCurrent();
        if (!stillCurrent) return false;

        if (errorsByConv.has(convId)) store.dispatch({ type: 'streamFailed', convId });
        if (!sawMeta && optimisticUserId) {
          const failure = errorsByConv.get(convId);
          errorsByConv.set(convId, requestRejected && failure
            ? { ...failure, retryable: false, accepted: false }
            : { code: 'REQUEST_UNCONFIRMED', message: '提问保存状态待确认，请重新打开会话核对', retryable: false, accepted: false });
          // A lost response is not proof that prep failed: do not silently remove an accepted user.
          // ★ 只动"当前正在看"的那个会话的 messages（后台会话的消息列表不在 `messages` 里）。
          if (requestRejected && store.getState().activeConvId === convId) {
            store.dispatch({ type: 'setMessages', messages: store.getState().messages.filter((m) => m.id !== optimisticUserId) });
          }
        }

        // N6 兜底：用户主动中止但 `aborted` 事件未达（如中途网络中断）→ 在此补标记，
        //   保证「已中止」与「正常完成」在 UI 上可区分。
        if (userAborted && !abortedEvent) store.dispatch({ type: 'streamAborted', convId });

        // 带令牌收尾：reducer 会校验它仍是"该会话的当前流"（双保险，见 chatStore 的 streamEnd 守门）
        store.dispatch({ type: 'streamEnd', convId, seq: mySeq });
        void finishReason;
      }

      return sawDone;
    },
    [store],
  );

  /**
   * 统一入口：先 abort **该会话**的旧流（每会话单写者），再起新流。
   *
   * ★ 只取代同一会话的旧流（REQ-20261202-004）：重新生成 / 编辑重发仍要"新流取代旧流"，
   *   但**不能波及其它会话**——那是"停 B 连带停 A"的根源。
   */
  const run = useCallback(
    (convId: string, messageId: string, makeStream: (signal: AbortSignal) => AsyncGenerator<ChatEvent>, onMeta?: () => void, replacingId?: string, optimisticUserId?: string) => {
      // ★ 先取令牌：流内所有动作（`streamStart` 与最终 `streamEnd`）都要带上它，
      //   `streamEnd` 会据此校验"只有当前流能收尾"（见 seqRef 注释）
      const mySeq = ++seqRef.current;
      // 每会话单写者：新流开始前必须中止**该会话**的旧流（重新生成 / 编辑重发均适用）
      errorsByConv.delete(convId);
      store.dispatch({ type: 'streamStart', convId, messageId, seq: mySeq, replacingId, at: new Date().toISOString() });
      const prev = activeCtrls.get(convId);
      if (prev) {
        abortedCtrls.add(prev);
        prev.abort();
      }
      const ctrl = new AbortController();
      activeCtrls.set(convId, ctrl);
      myCtrlRef.current = ctrl;
      return consume(convId, ctrl, makeStream, mySeq, onMeta, replacingId, optimisticUserId);
    },
    [consume, store],
  );

  const api = useMemo<ChatStreamApi>(() => {
    /** 本地临时 messageId：`meta` 到达前的占位（后端会在 meta 里给出真实 id） */
    const tempId = () => `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

    return {
      async send(
        convId: string,
        text: string,
        refs?: readonly ChatRef[],
        skills?: readonly string[],
        images?: readonly ChatImageRef[],
        eventRefs?: readonly ChatEventRef[],
      ): Promise<boolean> {
        const placeholder = tempId();
        // 乐观显示 user 消息（不落盘乐观，只做 UI 立即反馈；失败的可重试入口在错误槽）
        // 引用 / 图片一并乐观挂上：发出后立即可见"这一问带着哪些引用与图"（REQ-20261009-002 / 20261123-006）
        const cur = store.getState();
        store.dispatch({
          type: 'setMessages',
          messages: [
            ...cur.messages,
            {
              id: `local-user-${placeholder}`, role: 'user', content: text, at: new Date().toISOString(),
              ...(refs && refs.length > 0 ? { refs: [...refs] } : {}),
              ...(eventRefs && eventRefs.length > 0 ? { eventRefs: [...eventRefs] } : {}),
              ...(images && images.length > 0 ? { images: [...images] } : {}),
            },
          ],
        });
        return run(
          convId,
          placeholder,
          (signal) => streamMessage(convId, text, signal, refs, skills, images?.map((i) => i.id), eventRefs),
          undefined,
          undefined,
          `local-user-${placeholder}`,
        );
      },

      async regenerate(convId: string): Promise<boolean> {
        const current = store.getState().messages;
        const messages = current.some((m) => m.id.startsWith('local-assistant-'))
          ? current.filter((m) => !m.id.startsWith('local-assistant-')) : current;
        if (messages !== current) store.dispatch({ type: 'setMessages', messages });
        const last = messages[messages.length - 1];
        return run(convId, tempId(), (signal) => streamRegenerate(convId, signal), undefined, last?.role === 'assistant' ? last.id : undefined);
      },

      async editAndResend(
        convId: string,
        msgId: string,
        text: string,
        skills?: readonly string[],
        images?: readonly ChatImageRef[],
      ): Promise<boolean> {
        return run(
          convId,
          tempId(),
          (signal) => streamEditMessage(convId, msgId, text, signal, skills, images?.map((i) => i.id)),
          () => {
          // meta is emitted only after the server commits the edit/truncation.
          const messages = store.getState().messages;
          const idx = messages.findIndex((m) => m.id === msgId && m.role === 'user');
          if (idx >= 0) store.dispatch({ type: 'setMessages', messages: [
            ...messages.slice(0, idx), { ...messages[idx]!, content: text },
          ] });
        });
      },

      abort(convId?: string): void {
        // 传 convId = 只停该会话（「停止」按钮）；不传 = 停全部（切 scope / 卸载兜底）。
        // 模块级：任意实例都能停（跨 dock / page 实例「停止」，见 activeCtrls 注释）
        const targets: AbortController[] = [];
        if (convId !== undefined) {
          const ctrl = activeCtrls.get(convId);
          if (ctrl) targets.push(ctrl);
        } else {
          for (const ctrl of activeCtrls.values()) targets.push(ctrl);
        }
        // 空值契约：无活跃流时静默无操作
        for (const ctrl of targets) {
          abortedCtrls.add(ctrl);
          ctrl.abort();
        }
        // 从登记表摘除（真正的 map 清理在各自 consume 的 finally，此处先摘防重复 abort）
        if (convId !== undefined) activeCtrls.delete(convId);
        else activeCtrls.clear();
      },

      isStreaming(convId?: string): boolean {
        if (convId !== undefined) return activeCtrls.has(convId);
        return activeCtrls.size > 0;
      },
    };
  }, [run, store]);

  return api;
}

/**
 * 单个 SSE 事件 → store 动作。
 *
 * 拆成独立纯函数：事件分派表是本 hook 的核心知识，独立后可被直接阅读与（未来）单测，
 * 不必经过 React 渲染或网络环境。
 *
 * ★ `convId` 必须逐动作透传（REQ-20261202-004）：多条流并存时，事件属于哪个会话
 *   只能由调用方给出，store 侧无法推断（`activeConvId` 可能早就切走了）。
 */
function applyEvent(store: ChatStore, ev: ChatEvent, convId: string, mySeq: number, replacingId?: string): void {
  switch (ev.type) {
    case 'meta':
      // `meta` 给出真实 messageId 与（API-12）被丢弃轮数；重置为后端 id
      // ★ 必须带上令牌：否则该桶的 `seq` 会被清成 undefined，收尾守门随即失效
      store.dispatch({ type: 'streamStart', convId, messageId: ev.messageId, seq: mySeq, replacingId });
      return;

    case 'tool_start':
      store.dispatch({
        type: 'streamProgress',
        convId,
        step: toolStartStep(ev.mode, ev.name, ev.query, ev.args),
      });
      return;

    case 'tool_end':
      store.dispatch({
        type: 'streamProgress',
        convId,
        step: toolEndStep(ev.hits, ev.error, { durationMs: ev.durationMs, response: ev.response }),
      });
      return;

    case 'skill':
      // skill 按需加载（2026-10-13）：单事件 → 单步（无配对），与工具步骤同走 streamProgress
      store.dispatch({ type: 'streamProgress', convId, step: skillStep(ev) });
      return;

    case 'sources':
      store.dispatch({ type: 'streamSources', convId, sources: ev.sources });
      return;

    case 'degraded':
      store.dispatch({ type: 'streamDegraded', convId, mark: degradedMark(ev.reason, ev.message) });
      return;

    case 'reasoning':
      // D7：只进内存态
      store.dispatch({ type: 'streamReasoning', convId, text: ev.text });
      return;

    case 'content':
      store.dispatch({ type: 'streamContent', convId, text: ev.text });
      return;

    case 'done':
      // ★ 先用服务端落盘后的**真实 messageId** 校正本地 id：`meta` 给的是预估值
      //   （`conv.seq + messages.length + 1`），与落盘后的 `m{seq}` 可能不同。
      //   不校正会让本地消息 id 与磁盘不一致（重取/刷新后错位、来源引用挂不上去）。
      if (ev.messageId) store.dispatch({ type: 'streamMessageId', convId, messageId: ev.messageId });
      // `done.sources` 是落盘来源的权威副本（`sources` 事件可能因故未达）
      if (ev.sources) {
        store.dispatch({ type: 'streamSources', convId, sources: ev.sources });
      }
      // `done.warning` 必须落地：它是"本轮回答可能不完整"的唯一通道（S03 §5）
      // ★ 只给"当前正在看"的会话落提示：后台会话收尾时把提示写到 B 的输入区上方
      //   会让人莫名其妙（A 的警告属于 A，切回 A 才有意义）。
      if (store.getState().activeConvId === convId) {
        store.dispatch({ type: 'notice', text: warningNotice(ev.warning) });
      }
      return;

    case 'aborted':
      // ★ N6：标记"本轮被中止" → 收尾时写进消息的 `aborted`，UI 显示「已中止」
      //   （原先该事件落进下面的无操作分支 → 标记永远不显示，中止与正常完成外观相同）
      store.dispatch({ type: 'streamAborted', convId });
      // 中止路径同样给出**服务端落盘后的真实 id**（有内容落盘时）；空串表示未落盘 → 跳过
      if (ev.messageId) store.dispatch({ type: 'streamMessageId', convId, messageId: ev.messageId });
      return;

    // REQ-20261013-001：上下文用量（**字符口径**）—— 每轮上游请求前发出，比 `usage`
    // （只在本轮流末尾）早一整个回答时长，故流首即可展示"本轮基数"。
    // 消费方式：缓冲进桶，展示值 = 基数 + 正在生成的正文字符（逐字上涨）。
    case 'context':
      store.dispatch({ type: 'streamContext', convId, chars: ev.chars, parts: ev.parts });
      return;

    // usage / error 不改变累积态：
    // · usage → 由 done 后重取会话详情获得（落盘字段）
    // · error  → 走错误槽（见 consume 的 catch / API 层抛出）
    case 'usage':
    case 'error':
      return;
  }
}

/** `tool_start` → 生成中状态文案（R11a：工具往返期间必须有可见进展） */
/* 导出：ChatPanel 还原"落盘的历史步骤"时复用同一套文案，否则刷新前后会出现两套措辞 */
export function toolStartStep(
  mode: string | undefined,
  name?: string,
  query?: string,
  /**
   * 类型上允许 `string` 是为了如实描述**运行时**：`tool_start.args` 在 2026-11-11 之前是
   * `k=v` 拼接串，旧 daemon 仍在发。声明成纯对象会让断言骗过编译器、却漏掉真实入参形态。
   */
  args?: ChatToolArgsDisplay | string,
): ProgressStep {
  // 检索类工具（ki_search，带 mode）沿用检索文案；其余工具按工具名展示（批次 2 泛化）
  const label = mode !== undefined
    ? (mode === 'fulltext' ? '正在检索知识库…（全文）' : '正在检索知识库…（语义）')
    : `正在调用 ${name ?? '工具'}…`;
  /**
   * 运行时归一：2026-11-11 前 `tool_start.args` 是 `k=v` 拼接串（如 `group=start mode=full`）。
   * 前端先升级、daemon 还是旧版本时，这个字符串会被对象展开成
   * `{"0":"g","1":"r","2":"o",…}`（字符索引键）—— 用户实测看到的就是这个。
   *
   * 处理：**原样收进单键**而不是丢弃 —— `k=v` 串按空格切是不安全的（值本身可能含空格，
   * 如 `group=学习 路径`），无歧义反解做不到；包成一个键至少让人看清"这是旧格式摘要"，
   * 且重启 daemon 后自动变回结构化 JSON。
   */
  const argsObj: ChatToolArgsDisplay | undefined = typeof args === 'object' && args !== null && !Array.isArray(args)
    ? args
    : typeof args === 'string' && args.length > 0
      ? { 参数摘要: args }
      : undefined;
  return {
    kind: 'tool',
    phase: 'start',
    label,
    ...(name !== undefined ? { name } : {}),
    ...(query !== undefined ? { query } : {}),
    ...(mode !== undefined ? { mode } : {}),
    // 空对象不下发（后端 `defaultDescribe` 对空摘要也不产出 args 键，两侧口径一致）
    ...(argsObj !== undefined && Object.keys(argsObj).length > 0 ? { args: argsObj } : {}),
  };
}

/** `tool_end` → 结果或失败原因（必须成对，否则前端永久停留在"正在调用…"） */
export function toolEndStep(
  hits: number,
  error?: string,
  extra?: { name?: string; mode?: string; durationMs?: number; response?: ChatToolResponse },
): ProgressStep {
  // 检索类（带 mode 的落盘还原）保留命中数措辞；其余工具给通用完成态
  const label = error
    ? `调用失败：${error}`
    : extra?.mode !== undefined
      ? `已检索：命中 ${hits} 条`
      : hits > 0
        ? `已完成：${hits} 条结果`
        : '已完成';
  return { kind: 'tool', phase: 'end', label, hits, ...(error !== undefined ? { error } : {}), ...extra };
}

/**
 * `skill` 事件 → skill 加载步骤（2026-10-13）。
 *
 * 文案三态（**与工具行刻意不同**，让"AI 用了哪个 skill"一眼可辨）：
 * · 加载成功 → `已加载 skill：<名称>`（+ 正文字符数，展开可见描述）
 * · 已加载过 → `skill 已在会话中：<名称>`（未重复注入）
 * · 失败 → `skill 加载失败：<原因>`
 *
 * 导出：ChatPanel 还原"落盘的历史步骤"时复用同一套文案（刷新前后不得两套措辞）。
 */
export function skillStep(ev: Extract<ChatEvent, { type: 'skill' }>): ProgressStep {
  const name = ev.name || ev.id || 'skill';
  const label = ev.error !== undefined
    ? `skill 加载失败：${ev.error}`
    : ev.alreadyLoaded === true
      ? `skill 已在会话中：${name}`
      : `已加载 skill：${name}`;
  return {
    kind: 'skill',
    phase: 'end',
    label,
    name,
    skillId: ev.id,
    ...(ev.description ? { skillDescription: ev.description } : {}),
    ...(ev.chars > 0 ? { chars: ev.chars } : {}),
    ...(ev.alreadyLoaded === true ? { alreadyLoaded: true } : {}),
    ...(ev.error !== undefined ? { error: ev.error } : {}),
  };
}

/**
 * `degraded` 事件 → 可见标记（N17）。
 *
 * 文案优先取事件自带的 `message`（后端规范化文案），缺失时回退到本地 `DEGRADED_LABELS`——
 * 这样"标记必须可见"不依赖后端是否填了文案。
 */
function degradedMark(reason: DegradedMark['reason'], message: string): DegradedMark {
  return { reason, label: message || DEGRADED_LABELS[reason] };
}

/**
 * `done.warning` → 用户可见提示（S03 §5：会话过长 → 输入区上方提示「建议新建会话」）。
 *
 * 为什么必须有：该字段是"本轮回答可能不完整"的**唯一通道** —— 后端已产出，
 * 前端不消费即等于零反馈（原实现即如此，warning 连路由层都没透传）。
 */
function warningNotice(
  warning: 'tool-rounds-exhausted' | 'conversation-too-long' | undefined,
): string | null {
  if (warning === 'tool-rounds-exhausted') {
    return '已达检索轮次上限，本轮回答可能未覆盖全部相关信息';
  }
  if (warning === 'conversation-too-long') return '会话过长，建议新建会话';
  return null;
}

/** 供视图层读取/清除本轮错误（N4 的重试入口与错误块） */
export function getStreamError(convId: string | null): StreamError | null {
  if (!convId) return null;
  return errorsByConv.get(convId) ?? null;
}

export function clearStreamError(convId: string | null): void {
  if (!convId) return;
  errorsByConv.delete(convId);
}
