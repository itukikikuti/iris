import { Component, StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { App } from './App.tsx';
import './styles/base.css';
import './styles/session.css';
import './styles/tasks.css';
import './styles/settings.css';
import './styles/call.css';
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
      <div className="boot" role="alert">
        <img className="boot-logo" src="/icon.svg" alt="" />
        <h1 className="boot-title">画面を表示できませんでした</h1>
        <p className="boot-detail">{this.state.err.message}</p>
        <button type="button" className="btn btn-secondary" onClick={() => location.reload()}>
          <RefreshCw size={16} />
          再読み込み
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
