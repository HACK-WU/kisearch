import { createQoderAdapter } from '../qoder/adapter.js';
import type { HostHookAdapter } from '../core/types.js';

/** Qoder CN 与 Qoder 国际版协议相同，仅 id 不同（配置根 ~/.qoder-cn、CLI qoderclicn） */
export const qoderCnAdapter: HostHookAdapter = createQoderAdapter('qoder-cn');
