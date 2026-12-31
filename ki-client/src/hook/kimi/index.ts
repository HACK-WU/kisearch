export { kimiModule, kimiConfigRoot, kimiConfigTomlPath } from './installer.js';
export { kimiAdapter, kimiEvents } from './adapter.js';
export {
  KIMI_HOOKS_BEGIN, KIMI_HOOKS_END,
  renderHooksBlock, upsertManagedHooks, removeManagedHooks, findManagedSpan, assertTomlLooksSane,
} from './toml-hooks.js';
