import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Route, Router, Switch, useLocation } from 'wouter';
import { useHashLocation } from 'wouter/use-hash-location';
import { Phone, Settings as SettingsIcon } from 'lucide-react';
import type { UsageSnapshot, UsageWindow } from '../../shared/types.ts';
import { UnauthorizedError, api, connectEvents, onServerEvent, reconnectEvents, setToken } from './api.ts';
import { MainPage, SessionView } from './pages/SessionView.tsx';
import { SessionsPage } from './pages/SessionsPage.tsx';
import { CallPage } from './pages/CallPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';
import { TasksPage } from './pages/TasksPage.tsx';
import { cx } from './util.ts';

/** 状態はサーバーからの知らせ（SSE）で更新し続ける */
function useAppState() {
  const qc = useQueryClient();
  const [online, setOnline] = useState(false);
  const query = useQuery({ queryKey: ['state'], queryFn: api.state, staleTime: Infinity, retry: false });
  useEffect(() => {
    const off = onServerEvent((ev) => {
      if (ev.type === 'state') qc.setQueryData(['state'], ev.state);
    });
    const close = connectEvents(setOnline);
    return () => {
      off();
      close();
    };
  }, [qc]);
  return { ...query, online };
}

export function App() {
  return (
    <Router hook={useHashLocation}>
      <Shell />
    </Router>
  );
}

function Shell() {
  const { data: state, error, online, refetch } = useAppState();
  const [location] = useLocation();
  // 返事が要るもの：まだ片づけていない質問と、あなたのToDo
  const openCount =
    (state?.results.filter((r) => r.kind === 'question' && !r.seen).length ?? 0) +
    (state?.todos.filter((t) => t.status === 'open').length ?? 0);
  const runningCount = state?.sessions.filter((s) => s.status === 'running').length ?? 0;

  useEffect(() => {
    document.title = openCount ? `(${openCount}) iris` : 'iris';
  }, [openCount]);

  useEffect(() => {
    if (!location.startsWith('/sessions/') && location !== '/') window.scrollTo(0, 0);
  }, [location]);

  if (error instanceof UnauthorizedError) return <TokenForm onDone={() => refetch()} />;
  if (!state) return <div className="boot">{error ? `つながらない：${error.message}` : '起こしています…'}</div>;

  const tab = (href: string, active: boolean, label: React.ReactNode) => (
    <Link href={href} className={cx(active && 'active')}>
      {label}
    </Link>
  );

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-inner">
          <Link className="brand" href="/">
            <img src="/icon.svg" alt="" width={22} height={22} />
            <span>iris</span>
            <span className={cx('conn', online ? 'on' : 'off')} title={online ? 'つながっている' : '切れている（自動で繋ぎ直す）'} />
          </Link>
          <nav className="tabs">
            {tab('/', location === '/', <>メイン{state.main?.status === 'running' && <span className="badge live">…</span>}</>)}
            {tab('/tasks', location === '/tasks', <>タスク{openCount > 0 && <span className="badge">{openCount}</span>}</>)}
            {tab('/sessions', location.startsWith('/sessions'), <>セッション{runningCount > 0 && <span className="badge live">{runningCount}</span>}</>)}
          </nav>
          <div className="usage-strip">
            {Object.entries(state.usage ?? {}).map(([head, u]) => (
              <UsageMeter key={head} u={u} />
            ))}
          </div>
          <Link href="/call" className={cx('icon-btn', location.startsWith('/call') && 'active')} title="通話">
            <Phone size={17} />
          </Link>
          <Link href="/settings" className={cx('icon-btn', location === '/settings' && 'active')} title="設定">
            <SettingsIcon size={17} />
          </Link>
        </div>
      </header>
      <main>
        <Switch>
          <Route path="/sessions/:id">{(p) => <SessionView key={p.id} id={p.id} state={state} />}</Route>
          <Route path="/sessions">
            <SessionsPage state={state} />
          </Route>
          <Route path="/call/:id">{(p) => <CallPage key={p.id} sessionId={p.id} />}</Route>
          <Route path="/call">
            <CallPage />
          </Route>
          <Route path="/settings">
            <SettingsPage state={state} online={online} />
          </Route>
          <Route path="/tasks">
            <TasksPage state={state} />
          </Route>
          <Route>
            <MainPage state={state} />
          </Route>
        </Switch>
      </main>
    </div>
  );
}

/** 頭ごとの利用枠。覗けたときの、最後に分かった値 */
function UsageMeter({ u }: { u: UsageSnapshot }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  // 上の帯は横スクロールする（overflow で中身が切られる）ので、
  // popover は body に出し、画面内に収まる位置を毎回はかり直す
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const trigger = triggerRef.current?.getBoundingClientRect();
      if (!trigger) return;
      const popover = popoverRef.current?.getBoundingClientRect();
      const width = popover?.width ?? 210;
      const height = popover?.height ?? 0;
      const margin = 8;
      const maxLeft = Math.max(margin, window.innerWidth - width - margin);
      const left = Math.min(Math.max(margin, trigger.right - width), maxLeft);
      let top = trigger.bottom + 8;
      if (top + height > window.innerHeight - margin && trigger.top - height - 8 >= margin) {
        top = trigger.top - height - 8;
      }
      setPos((prev) => (prev && prev.top === top && prev.left === left ? prev : { top, left }));
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!ref.current?.contains(target) && !popoverRef.current?.contains(target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const win = (fallback: string, w?: UsageWindow) => {
    if (!w) return null;
    const label = w.label ?? fallback;
    return (
      <span key={label} className={cx('usage-win', w.percent >= 90 && 'hot')}>
        <span className="usage-label">{label}</span>
        <span>{w.percent}%</span>
        <span className="usage-reset">（{w.resetsAt}）</span>
      </span>
    );
  };
  if (!u.session && !u.week) return null;
  return (
    <div className="usage" ref={ref}>
      <button ref={triggerRef} type="button" className="usage-trigger" aria-label={`${u.label ?? '利用枠'} の使用状況`} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {u.label && <span className="usage-head">{u.label}</span>}
        {([['5時間', u.session], ['週', u.week]] as const).map(([fallback, w]) => w && (
          <span key={fallback} className={cx('usage-ring', w.percent >= 90 && 'hot')} style={{ '--usage-percent': `${Math.max(0, Math.min(100, w.percent))}%` } as React.CSSProperties} title={`${w.label ?? fallback} ${w.percent}%`}>
            <span>{w.percent}</span>
          </span>
        ))}
      </button>
      {open && createPortal(
        <div
          ref={popoverRef}
          className="usage-popover"
          style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' }}
        >
          <strong>{u.label ?? '使用状況'}</strong>
          {win('5時間', u.session)}
          {win('週', u.week)}
        </div>,
        document.body,
      )}
    </div>
  );
}

function TokenForm({ onDone }: { onDone: () => void }) {
  return (
    <form
      className="token-form"
      onSubmit={(e) => {
        e.preventDefault();
        setToken(String(new FormData(e.currentTarget).get('token') ?? ''));
        // 前の合言葉（空）で開いた知らせの流れは 401 で止まっているので、新しい合言葉で開き直す
        reconnectEvents();
        onDone();
      }}
    >
      <img src="/icon.svg" alt="" width={48} height={48} />
      <label>
        合言葉
        <input name="token" type="password" autoFocus />
      </label>
      <button type="submit" className="primary">
        入る
      </button>
    </form>
  );
}

