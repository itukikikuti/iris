import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Route, Switch, useLocation } from 'wouter';
import { Eye, EyeOff, FolderOpen, Inbox, Layers, Loader2, MessageSquare, Phone, RefreshCw, Settings as SettingsIcon, CircleAlert } from 'lucide-react';
import type { UsageSnapshot, UsageWindow } from '../../shared/types.ts';
import { UnauthorizedError, api, connectEvents, getToken, onServerEvent, reconnectEvents, setToken } from './api.ts';
import { MainPage, SessionView } from './pages/SessionView.tsx';
import { SessionsPage } from './pages/SessionsPage.tsx';
import { CallPage } from './pages/CallPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';
import { TasksPage } from './pages/TasksPage.tsx';
import { FilesPage } from './pages/FilesPage.tsx';
import { setFileRoots } from './files.ts';
import { DialogHost } from './components/Dialog.tsx';
import { LightboxHost } from './components/Images.tsx';
import { ago, cx, usageLevel, usageWindowLabel } from './util.ts';

/** 状態はサーバーからの知らせ（SSE）で更新し続ける */
function useAppState() {
  const qc = useQueryClient();
  const [online, setOnline] = useState(false);
  const query = useQuery({ queryKey: ['state'], queryFn: api.state, staleTime: Infinity, retry: false });
  // 切れたときの繋ぎ直しは connectEvents の側がする（401・502 で止まったときも、間を空けて繋ぎ直す）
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
  // ログインし直したとき・再試行のときは、新しいアクセストークンですぐ繋ぎ直す
  return { ...query, online, reconnect: reconnectEvents };
}

/** 少しの間だけ切れたときは知らせない（読み込み直後のちらつきを防ぐ） */
function useShowOffline(online: boolean): boolean {
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (online) {
      setShow(false);
      return;
    }
    const timer = setTimeout(() => setShow(true), 2500);
    return () => clearTimeout(timer);
  }, [online]);
  return show;
}

// 前のハッシュの URL（#/tasks など。リンクやブックマークに残っている）は、パスに移す
if (location.hash.startsWith('#/')) history.replaceState(null, '', location.hash.slice(1));

/** 画面の中へのリンク（<a href="/…">。Markdown の中のものも）は、読み込み直さずに移る。/api・/assets と、直下のファイル（/icon.svg など）は除く */
function useInAppLinks() {
  const [, navigate] = useLocation();
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.('a[href]');
      if (!(a instanceof HTMLAnchorElement) || a.target || a.hasAttribute('download') || a.origin !== location.origin) return;
      if (/^\/(api|assets)\//.test(a.pathname) || /^\/[^/]*\./.test(a.pathname)) return;
      if (a.pathname === location.pathname && a.hash) return; // 同じ画面の中の #… はブラウザに任せる
      e.preventDefault();
      navigate(a.pathname + a.search + a.hash);
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [navigate]);
}

export function App() {
  useInAppLinks();
  return (
    <>
      <Shell />
      <DialogHost />
      <LightboxHost />
    </>
  );
}

/** トップバーの高さを --topbar-h に入れる（接続の帯が出ると高さが変わる）。画面の上に固定するものが、これの下に並ぶ */
function trackTopbar(el: HTMLElement) {
  const root = document.documentElement;
  const ro = new ResizeObserver(() => root.style.setProperty('--topbar-h', `${el.offsetHeight}px`));
  ro.observe(el);
  return () => ro.disconnect();
}

function Shell() {
  const { data: state, error, online, refetch, isFetching, reconnect } = useAppState();
  const showOffline = useShowOffline(online);
  const [location] = useLocation();
  // 返信が要るもの：未読の質問と、未完了の ToDo
  const openCount =
    (state?.results.filter((r) => r.kind === 'question' && !r.seen).length ?? 0) +
    (state?.todos.filter((t) => t.status === 'open').length ?? 0);
  const runningCount = state?.sessions.filter((s) => s.status === 'running').length ?? 0;
  // メインの欄はエージェントの会話も含む（どれかが動いていれば点を出す）
  const mainRunning = state?.main?.status === 'running' || (state?.teams ?? []).some((s) => s.status === 'running');
  const leadPage = location === '/' || location.startsWith('/agents/');

  useEffect(() => {
    document.title = openCount ? `(${openCount}) iris` : 'iris';
  }, [openCount]);

  useEffect(() => {
    if (!location.startsWith('/sessions/') && !location.startsWith('/agents/') && location !== '/') window.scrollTo(0, 0);
  }, [location]);

  if (error instanceof UnauthorizedError) {
    return (
      <LoginScreen
        onLogin={async () => {
          const r = await refetch();
          if (r.error instanceof UnauthorizedError) return false;
          reconnect();
          return true;
        }}
      />
    );
  }
  if (!state) {
    if (error) {
      return (
        <div className="boot" role="alert">
          <img className="boot-logo" src="/icon.svg" alt="" />
          <h1 className="boot-title">サーバーに接続できません</h1>
          <p className="boot-detail">{error.message}</p>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={isFetching}
            onClick={() => {
              void refetch();
              reconnect();
            }}
          >
            {isFetching ? <Loader2 className="spin" size={16} /> : <RefreshCw size={16} />}
            {isFetching ? '接続中…' : '再試行'}
          </button>
        </div>
      );
    }
    return (
      <div className="boot" role="status">
        <span className="boot-status">
          <Loader2 className="spin" size={18} />
          読み込み中…
        </span>
      </div>
    );
  }

  // Markdown の中のファイルへのリンクを、ファイル画面へのリンクに直すため（描く前に覚えさせる）
  setFileRoots(state);
  const usage = Object.entries(state.usage ?? {}).filter(([, u]) => u.session || u.week);
  const nav = (href: string, active: boolean, icon: React.ReactNode, label: string, extra?: React.ReactNode) => (
    <Link href={href} className={cx('nav-item', active && 'active')} aria-current={active ? 'page' : undefined}>
      {icon}
      <span className="nav-label">{label}</span>
      {extra}
    </Link>
  );

  return (
    <div className="app">
      <header className="topbar" ref={trackTopbar}>
        <div className="topbar-inner">
          <Link className="brand" href="/" aria-label="iris（メイン）">
            <span className="brand-mark">
              <img src="/icon.svg" alt="" width={24} height={24} />
              <span
                className={cx('conn-dot', online ? 'on' : 'off')}
                title={online ? 'サーバーに接続中' : '再接続中…'}
                aria-label={online ? 'サーバーに接続中' : '再接続中…'}
                role="img"
              />
            </span>
            <span className="brand-name">iris</span>
          </Link>
          <nav className="nav" aria-label="ページ">
            {nav(
              '/',
              leadPage,
              <MessageSquare size={16} />,
              'メイン',
              mainRunning && <span className="pulse-dot" role="img" aria-label="実行中" title="実行中" />,
            )}
            {nav(
              '/tasks',
              location === '/tasks',
              <Inbox size={16} />,
              'タスク',
              openCount > 0 && (
                <span className="count-badge" title={`対応待ち ${openCount} 件`}>
                  {openCount}
                  <span className="sr-only"> 件の対応待ち</span>
                </span>
              ),
            )}
            {nav(
              '/sessions',
              location.startsWith('/sessions'),
              <Layers size={16} />,
              'セッション',
              runningCount > 0 && (
                <span className="count-badge count-badge-ok" title={`実行中 ${runningCount} 件`}>
                  {runningCount}
                  <span className="sr-only"> 件実行中</span>
                </span>
              ),
            )}
            {nav('/files', location === '/files' || location.startsWith('/files/'), <FolderOpen size={16} />, 'ファイル')}
          </nav>
          <div className="topbar-actions">
            {usage.length > 0 && (
              <>
                <div className="usage-strip">
                  {usage.map(([key, u]) => (
                    <UsageMeter key={key} id={key} name={u.label ?? key} u={u} />
                  ))}
                </div>
                <span className="topbar-divider" aria-hidden="true" />
              </>
            )}
            <Link
              href="/call"
              className={cx('icon-btn', location.startsWith('/call') && 'active')}
              title="通話"
              aria-label="通話"
              aria-current={location.startsWith('/call') ? 'page' : undefined}
            >
              <Phone size={18} />
            </Link>
            <Link
              href="/settings"
              className={cx('icon-btn', location === '/settings' && 'active')}
              title="設定"
              aria-label="設定"
              aria-current={location === '/settings' ? 'page' : undefined}
            >
              <SettingsIcon size={18} />
            </Link>
          </div>
        </div>
        {showOffline && (
          <div className="conn-banner" role="status">
            <Loader2 className="spin" size={13} />
            再接続中…
          </div>
        )}
      </header>
      <main>
        <Switch>
          <Route path="/sessions/:id">{(p) => <SessionView key={p.id} id={p.id} state={state} />}</Route>
          <Route path="/agents/:id">{(p) => <SessionView key={p.id} id={p.id} state={state} lead />}</Route>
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
          <Route path="/files/*?">
            <FilesPage />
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

/** プロバイダーごとの使用量。最後に取得できた値を出す */
function UsageMeter({ id, name, u }: { id: string; name: string; u: UsageSnapshot }) {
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
      const width = popover?.width ?? 248;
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
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const clamp = (w: UsageWindow | undefined) => (w ? { ...w, percent: Math.max(0, Math.min(100, w.percent)) } : undefined);
  const session = clamp(u.session);
  const week = clamp(u.week);
  const windows = [
    session && { ...session, kind: 'session' as const, name: usageWindowLabel(session.label ?? '5時間') },
    week && { ...week, kind: 'week' as const, name: usageWindowLabel(week.label ?? '週') },
  ].filter((w) => !!w);
  if (!windows.length) return null;
  const summary = windows.map((w) => `${w.name} ${w.percent}%`).join('、');
  const color = ['claude', 'codex', 'ollama'].includes(id) ? id : undefined;

  return (
    <div className={cx('usage', color && `usage-${color}`)} ref={ref}>
      <button
        ref={triggerRef}
        type="button"
        className="usage-trigger"
        aria-label={`${name} の使用量: ${summary}`}
        title={session ? `${name}: ${windows[0].name} ${session.percent}%` : name}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((value) => !value)}
      >
        <span className="usage-head">{name}</span>
        <UsageRings session={session?.percent} week={week?.percent} />
      </button>
      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className={cx('popover usage-popover', color && `usage-${color}`)}
            role="dialog"
            aria-label={`${name} の使用量`}
            style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' }}
          >
            <div className="usage-pop-head">
              <strong>{name}</strong>
              {u.at && <span>更新: {ago(u.at)}</span>}
            </div>
            {windows.map((w) => (
              <div key={w.name} className="usage-pop-win">
                <div className="usage-pop-line">
                  <span>{w.name}</span>
                  <strong className={cx(usageLevel(w.percent) === 'hot' && 'hot')}>{w.percent}%</strong>
                </div>
                <div className={cx('meter', usageLevel(w.percent))}>
                  <span style={{ width: `${w.percent}%` }} />
                </div>
                {w.resetsAt && w.resetsAt !== '?' && <div className="usage-pop-reset">リセット: {w.resetsAt}</div>}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** 外側が5時間枠、内側が週間枠の同心円。数字は5時間枠だけ */
function UsageRings({ session, week }: { session?: number; week?: number }) {
  const ring = (kind: 'session' | 'week', r: number, percent: number) => (
    <g className={cx('usage-ring', kind, usageLevel(percent))}>
      <circle className="usage-track" cx="15" cy="15" r={r} />
      <circle className="usage-fill" cx="15" cy="15" r={r} pathLength={100} strokeDasharray={`${percent} 100`} />
    </g>
  );
  return (
    <span className="usage-rings" aria-hidden="true">
      <svg viewBox="0 0 30 30">
        {session !== undefined && ring('session', 13.5, session)}
        {week !== undefined && ring('week', 9.25, week)}
      </svg>
      {session !== undefined && <span className="usage-num">{session}</span>}
    </span>
  );
}

function LoginScreen({ onLogin }: { onLogin: () => Promise<boolean> }) {
  // 保存済みのトークンで 401 になったときは、最初からそれを伝える
  const [error, setError] = useState(() => (getToken() ? '保存されているアクセストークンではログインできませんでした。' : ''));
  const [value, setValue] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);

  return (
    <div className="auth">
      <form
        className="auth-card"
        onSubmit={async (e) => {
          e.preventDefault();
          const token = value.trim();
          if (!token) {
            setError('アクセストークンを入力してください。');
            return;
          }
          setBusy(true);
          setError('');
          setToken(token);
          const ok = await onLogin().catch(() => false);
          setBusy(false);
          if (!ok) setError('アクセストークンが正しくありません。');
        }}
      >
        <div className="auth-head">
          <img src="/icon.svg" alt="" width={44} height={44} />
          <h1 className="auth-title">iris にログイン</h1>
          <p className="auth-desc">アクセストークンを入力してください。</p>
        </div>
        <label className="field">
          アクセストークン
          <span className="input-wrap">
            <input
              className="input"
              name="token"
              type={visible ? 'text' : 'password'}
              autoComplete="current-password"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              value={value}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'token-error' : 'token-hint'}
              onChange={(e) => setValue(e.target.value)}
            />
            <button
              type="button"
              className="icon-btn"
              aria-label={visible ? 'アクセストークンを隠す' : 'アクセストークンを表示'}
              title={visible ? '隠す' : '表示'}
              onClick={() => setVisible((v) => !v)}
            >
              {visible ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </span>
          {error ? (
            <span id="token-error" className="form-error" role="alert">
              <CircleAlert size={14} />
              {error}
            </span>
          ) : (
            <span id="token-hint" className="hint">
              サーバーの config.json にある authToken の値です。
            </span>
          )}
        </label>
        <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={busy}>
          {busy && <Loader2 className="spin" size={16} />}
          {busy ? 'ログイン中…' : 'ログイン'}
        </button>
      </form>
    </div>
  );
}
