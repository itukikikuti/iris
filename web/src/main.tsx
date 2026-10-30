import { Component, StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App.tsx';
import './styles.css';
import { installGlobalLog } from './clientLog.ts';

installGlobalLog();

const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false } } });

/** 描くときの失敗で、画面が真っ白のまま止まらないようにする（何が起きたかと、読み込み直す手を出す） */
class RootBoundary extends Component<{ children: ReactNode }, { err?: Error }> {
  state: { err?: Error } = {};
  static getDerivedStateFromError(err: Error) {
    return { err };
  }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <div className="boot">
        <p>画面の表示で失敗した：{this.state.err.message}</p>
        <button type="button" onClick={() => location.reload()}>
          読み込み直す
        </button>
      </div>
    );
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootBoundary>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </RootBoundary>
  </StrictMode>,
);
