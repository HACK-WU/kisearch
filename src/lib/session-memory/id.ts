/** 会话/线程 ID 统一字符约束（Hook 请求、事件会话关联、Codex 来源元数据共用） */
export const ID_RE = /^[\w.:-]{1,160}$/;
