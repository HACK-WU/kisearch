/**
 * scopeContext.tsx —— 全局 scope 上下文（跨页面共享，localStorage 持久化）
 */

import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ReactNode,
} from 'react';
import { canSwitchScope } from './scopeSwitchLock';

const STORAGE_KEY = 'ki-web:scope';

interface ScopeContextValue {
  scope: string;
  setScope: (s: string) => void;
}

const ScopeContext = createContext<ScopeContextValue>({
  scope: 'default',
  setScope: () => {},
});

export function ScopeProvider({ children }: { children: ReactNode }): JSX.Element {
  const [scope, setScopeState] = useState<string>(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) ?? 'default';
    } catch {
      return 'default';
    }
  });

  /**
   * 唯一写入口：生成中禁止切换（REQ-20261130-001）。
   * ★ 拦在这里而不是只锁选择器：搜索页 `?scope=`、浏览页 target、回收站跳转
   *   也都经此入口，漏一个就能绕道把在途回答 abort 掉。
   * ★ 只拦写；`useScopeValue()` 的读取语义与签名未变。
   */
  const setScope = useCallback((s: string): void => {
    if (!canSwitchScope()) return;
    setScopeState(s);
    try {
      localStorage.setItem(STORAGE_KEY, s);
    } catch {
      /* 忽略 */
    }
  }, []);

  return (
    <ScopeContext.Provider value={{ scope, setScope }}>
      {children}
    </ScopeContext.Provider>
  );
}

export function useScope(): ScopeContextValue {
  return useContext(ScopeContext);
}

export function useScopeValue(): string {
  return useContext(ScopeContext).scope;
}
