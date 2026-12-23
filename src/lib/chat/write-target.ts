/**
 * write-target.ts —— 对话写工具的「视图 → 真实知识库」解析（2026-12-01）。
 *
 * ═══ 为什么需要 ═══
 * 对话写工具的 `scope` 由 daemon 从**会话**注入，且 schema 刻意剥离 `scope`
 * （`mcp-tool-registry.ts` 头注释 N23/§5.1：模型不可指定 scope）。用户把顶栏切到
 * **视图**时，注入的就是视图名 —— 而写锁内的 `assertNotScopeView` 会直接抛
 * `VIEW_NOT_WRITABLE`（`scope-policy.ts:306`），于是 `ki_edit_relation` /
 * `ki_sync_relation` / `ki_delete_relation` 在视图会话里**必然失败**，且报错文案是给
 * CLI 看的（`请改用其中一个成员，例如 ki sync-relation --scope ro`），对话模型
 * 既不能传 `scope` 也不能传 `member`，只能反复重试。
 *
 * ★ 注意这与「只读」正交：`isScopeReadonly` 走 `scopeReadonlyReason` 精确匹配
 *   （`config.ts` 的派生判定：数据源锁定 / 手工名单），**不存在**「视图成员只读传染视图」的路径。
 *   视图里一个只读库都没有时写入照样被拒（实测已证）。只读成员库只是让报错文案里
 *   出现「只读聚合」四个字，把排查方向带偏。
 *
 * ═══ 语义（与读侧 `get-module-info-view.ts` 对齐，但不做逐库探测）═══
 * 读可以「逐库探测 + 唯一命中」，写不行 —— 写一个不存在的文档会**创建**它，
 * 探测会凭空造出文档。故写侧只允许：
 *   显式 `member` → 校验「是成员」**且「本人有授权」** → 用它
 *   单成员视图   → 无歧义 → 自动采用
 *   多成员且未指定 → 拒绝并列候选（含只读标记），由模型/用户选
 *
 * ═══ 授权（安全不变量，不可省）═══
 * `member` 是模型可填的入参，**必须**按当前 Token 的授权集合校验，否则它会变成
 * 绕过视图成员授权的写入通道：Token 只授权了视图名、未授权某成员时，
 * 旧实现（只判 `members.includes`）会让它写入那个未授权的库。
 * 判定统一走 `scope-access.ts::isScopeAccessAllowed`（视图名 ∧ 全部成员，全有或全无），
 * 与 MCP `tools/call`、Web REST、治理页完全同源。
 *
 * 非视图一律原样透传，零回归。
 */

import { isScopeReadonly, loadConfig } from '../config.js';
import { getViewMembers, isViewName } from '../scope-view.js';
import { isScopeAccessAllowed } from '../scope-access.js';

export interface ChatWriteTargetOk {
  kind: 'single';
  /** 真正要写入的知识库名（非视图） */
  scope: string;
  /** 会话 scope 是视图时给出视图名，便于结果里回显"写到了哪个成员" */
  view?: string;
}

export interface ChatWriteTargetRejected {
  kind: 'bad-member' | 'needs-member';
  view: string;
  /** 视图**全部**成员（仅用于结构化字段；文案只用 `writable`，避免泄露未授权库名） */
  members: string[];
  /** 本人有授权**且**未设只读的成员 */
  writable: string[];
  /** 仅 bad-member：调用方传错的那个名字 */
  member?: string;
  /**
   * 该视图**整体**是否对本人可见（视图名 ∧ 全部成员都被授权）。
   *
   * false ⇒ 本人只能看到视图的一部分成员，此时连视图名都不该出现在提示里：
   * 对外表现为「视图不可用」，与 `scope-access.ts` 的 fail-closed 保持一致。
   */
  authorized?: boolean;
}

export type ChatWriteTarget = ChatWriteTargetOk | ChatWriteTargetRejected;

/** 去掉重名、保持视图定义顺序 */
function unique(names: string[]): string[] {
  return [...new Set(names)];
}

export interface ResolveWriteTargetOptions {
  /**
   * 草稿探测：仅 `ki_edit_relation` 的 view / finish / cancel 需要。
   *
   * `edit` 建草稿时模型可能指定了 `member`，但后续轮次很容易忘记再传一次；
   * 草稿文件本身存在**成员库**的 `.relation-edits/` 下，所以按成员逐个试读即可
   * 找回真实库 —— 这是**只读探测**，不会创建任何东西。
   * 注入而非直接 import，保持本模块纯逻辑、可单测。
   */
  probeDraft?: (member: string) => boolean;
  /**
   * 当前 Token 的授权集合（`null` = 鉴权未启用，全放行）。
   *
   * ★ 缺省按 **null（全放行）** 处理，仅为兼容不涉及写工具的旧调用方与单测；
   *   对话链路必须显式传入，由 `tool-loop` 从 `chat-routes` 的 `ctx.authScopes` 透传。
   *   写成「缺省即拒绝」会打断所有既有调用方（含本仓 15 个测试的构造方式），
   *   而真正的越权入口是 `member`，校验点就在这里，故缺省放行不构成新的越权面。
   */
  authScopes?: readonly string[] | null;
}

/**
 * 解析写目标。
 *
 * @param scope 会话注入的 scope（可能是视图名）
 * @param member 模型显式指定的成员库（仅在视图下有意义）
 */
export function resolveChatWriteTarget(
  scope: string | undefined,
  member?: string,
  options: ResolveWriteTargetOptions = {},
): ChatWriteTarget {
  const name = (scope ?? '').trim();
  // 空值 / 非视图：原样透传，行为与本改造前完全一致
  if (!name) return { kind: 'single', scope: name };
  const config = loadConfig();
  if (!isViewName(config, name)) return { kind: 'single', scope: name };

  // 视图成员读取失败（views.json 损坏）时 isViewName 已退化为 false，走不到这里；
  // 仍兜一层：抛错不如退回原 scope 让下游给出既有报错，避免把配置问题伪装成参数问题。
  let members: string[];
  try {
    members = unique(getViewMembers(config, name));
  } catch {
    return { kind: 'single', scope: name };
  }
  if (members.length === 0) return { kind: 'single', scope: name };

  /*
   * 授权：先判「视图整体是否可见」（与 MCP / REST / 治理页同一份实现）。
   * 不可见 ⇒ 直接拒绝，且**不返回任何成员名** —— 否则受限 Token 能靠
   * 「构造一个必然失败的 member」套出未授权库的名字。
   */
  const scopes = options.authScopes ?? null;
  const granted = (m: string): boolean => {
    if (scopes === null) return true; // 鉴权未启用
    // 视图名：`isScopeAccessAllowed` 会连带校验「全部成员」
    if (m === name) return isScopeAccessAllowed([...scopes], m, { viewMembers: () => members });
    /*
     * ★ 成员名是**非视图**，必须显式比对授权集合：`missingViewMembers` 对
     *   「不是视图」的名字返回 null（= 无缺失），只调 `isScopeAccessAllowed`
     *   会把任何成员名都判成通过，等于没校验。
     */
    return scopes.includes('all') || scopes.includes(m);
  };
  if (!granted(name)) {
    return { kind: 'needs-member', view: name, members: [], writable: [], authorized: false };
  }

  const writable = members.filter((m) => !isScopeReadonly(config, m));
  const asked = member?.trim();

  if (asked) {
    if (!members.includes(asked)) {
      return { kind: 'bad-member', view: name, member: asked, members, writable, authorized: true };
    }
    /*
     * ★ 成员授权：视图整体可见**不等于**每个成员都可见 —— `ki view add` 之后
     *   旧 Token 仍只授权了旧成员集。写入是最重的动作，逐成员再判一次。
     */
    if (!granted(asked)) {
      return { kind: 'bad-member', view: name, member: asked, members: [], writable, authorized: true };
    }
    return { kind: 'single', scope: asked, view: name };
  }

  // 单成员视图无歧义：自动采用（只读成员照旧由写锁抛 SCOPE_READONLY，不在这里吞掉）
  // 授权已在上面整体判定过，此处不必再判。
  if (members.length === 1) return { kind: 'single', scope: members[0]!, view: name };

  /*
   * 多成员视图 + 未传 member：先试草稿探测（仅 edit 的后续动作会注入）。
   * 顺序在 needs-member 之前 —— 只读成员也可能有草稿
   * （草稿建好之后才被设为只读），故探测范围用 members 而非 writable；
   * 命中的成员若不可写，由写锁给出精确的 SCOPE_READONLY（比"请指定 member"更准）。
   * 🛡 命中后仍走一遍 `granted`：草稿可能建在「当时有授权、之后被撤权」的库上。
   */
  if (options.probeDraft) {
    const hits = members.filter((m) => {
      try {
        return options.probeDraft!(m);
      } catch {
        return false;
      }
    });
    if (hits.length === 1 && granted(hits[0]!)) {
      return { kind: 'single', scope: hits[0]!, view: name };
    }
    // 多命中（同一 edit_id 在多个成员库都存在）/ 唯一命中但无授权：不猜，让调用方显式指定
  }

  return { kind: 'needs-member', view: name, members, writable, authorized: true };
}

/**
 * 被拒时的工具返回体。
 *
 * 文案必须自解释：MCP/对话客户端只看到这段文本。四要素 ——
 * ① 为什么写不了（视图不是知识库）② 怎么改（加 member）③ 候选清单（标明只读）
 * ④ 全只读时的解除命令。**不得**只说"请用成员"，那等于让模型猜。
 */
export function writeTargetRejection(outcome: ChatWriteTargetRejected): Record<string, unknown> {
  /*
   * 视图整体不可见（本人只被授权了部分成员）：对外只说「不可用」。
   *
   * ★ 绝不返回成员清单 —— 受限 Token 只要构造一次必然失败的写入，就能把
   *   未授权库的名字套出来。这与 `chat-routes.ts::rejectScopeViolation`
   *   「响应体脱敏，不下发 scope 名，防枚举探测」同一条纪律。
   */
  if (outcome.authorized === false) {
    return {
      ok: false,
      code: 'VIEW_FORBIDDEN',
      error: `当前会话的视图 ${outcome.view} 对你不可用（未被授权，或成员已变更需要重新授权）。`
        + '请联系管理员为该 Token 重新授权该视图，或改用你有权限的知识库。',
    };
  }

  const listed = outcome.members
    .map((m) => (outcome.writable.includes(m) ? m : `${m}（只读）`))
    .join('、');

  if (outcome.kind === 'bad-member') {
    return {
      ok: false,
      code: 'VIEW_MEMBER_INVALID',
      view: outcome.view,
      members: outcome.members,
      writable: outcome.writable,
      error: `member "${outcome.member ?? ''}" 不是视图 ${outcome.view} 的成员。`
        + `本视图的成员库：${listed}。`
        + (outcome.writable.length > 0
          ? `请用 member 指定其中一个可写库，例如 "member": "${outcome.writable[0]}".`
          : '该视图的成员全部为只读，无法写入。'),
    };
  }

  /*
   * ⚠️ 这里**刻意不写「只读聚合」**（写锁层 `scope-policy.ts` 的历史文案用了它）：
   * 那句话让人以为"视图是因为成员只读才不能写"，而真实原因是"视图不是知识库、
   * 没有可写入的落点"—— 全可写成员的视图同样被拒。文案必须把两者说清楚，
   * 否则调用方会去关只读（无效，且有把库改开的破坏性）。
   */
  const base = `当前会话的 scope 是视图 ${outcome.view}；视图只是多个知识库的检索聚合，不是知识库本身，写入必须落到具体的成员库。`
    + `本视图的成员库：${listed}。`;
  const hint = outcome.writable.length > 0
    ? `请用 member 参数指定目标库（可写：${outcome.writable.join('、')}），例如 "member": "${outcome.writable[0]}"；只需要指定一次，后续同类操作沿用。`
    : '该视图的成员全部为只读：如确需写入，先在各成员库上解除只读（数据源锁定的库需先移除数据源，再执行 ki scope readonly <库名> --off 或配置 wiki 回写），或改用可写的知识库。';

  return {
    ok: false,
    code: outcome.writable.length > 0 ? 'VIEW_WRITE_NEEDS_MEMBER' : 'VIEW_WRITE_ALL_READONLY',
    view: outcome.view,
    members: outcome.members,
    writable: outcome.writable,
    error: base + hint,
  };
}

/**
 * 给成功结果补「实际写到了哪个成员」。
 *
 * 只在会话 scope 是视图时补 `member`（并保留 `view`）：单库场景结果形状**零变化**，
 * 既有调用方与测试不受影响。模型据此在后续调用里沿用同一个 member。
 */
export function withWriteTarget<T>(result: T, target: ChatWriteTargetOk): T {
  if (!target.view) return result;
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return result;
  return { ...(result as Record<string, unknown>), view: target.view, member: target.scope } as T;
}