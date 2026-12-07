/**
 * mcp-help.mjs 的类型声明。
 *
 * 该模块刻意是 .mjs 而非 .ts：`bin/ki.mjs` 需要在**不加载 jiti / 任何 TS 模块**的前提下
 * 直接 import 它并打印帮助（`ki mcp -h` 的快路径）。TypeScript 不会为 .mjs 推断声明，
 * 故此处手写——五个常量与 mcp-help.mjs 的 export 一一对应，改那边记得同步这里。
 */
export declare const MCP_HELP: string;
export declare const TOKEN_HELP: string;
export declare const RESTART_HELP: string;
export declare const STATUS_HELP: string;
export declare const STOP_HELP: string;
