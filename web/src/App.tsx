/**
 * App.tsx —— 应用根：QueryClient + ScopeProvider + 路由
 */

import { useEffect } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router-dom';
import { subscribeLlmConfigSync } from '@/lib/llmAvailability';
import { ScopeProvider } from '@/lib/scopeContext';
import { AuthProvider } from '@/lib/authContext';
import { AppRoutes } from '@/router/routes';
import './styles/ki.css';
import './styles/users-v2.css';
/* 知识库多选下拉：视图页与 Token 创建表单共用（全局引入，不随页面懒加载） */
import './styles/scope-picker.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

export function App(): JSX.Element {
  // LLM 状态缓存全局单订阅（只挂一份，避免多实例各监听一次保存事件发出 N 个并发 GET）
  useEffect(() => subscribeLlmConfigSync(queryClient), []);
  return (
    <QueryClientProvider client={queryClient}>
      <ScopeProvider>
        <BrowserRouter>
          <AuthProvider>
            <AppRoutes />
          </AuthProvider>
        </BrowserRouter>
      </ScopeProvider>
    </QueryClientProvider>
  );
}

export default App;
