import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Route, Router, Switch, useLocation } from 'wouter';
import { useHashLocation } from 'wouter/use-hash-location';
import { Eye, EyeOff, FolderOpen, Inbox, Layers, Loader2, MessageSquare, Phone, RefreshCw, Settings as SettingsIcon, CircleAlert, X } from 'lucide-react';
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

export function App() {
  return (
    <Router hook={useHashLocation}>
      <Shell />
      <DialogHost />
      <LightboxHost />
    </Router>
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
  // 詳細を開いている使用量（プロバイダーの ID）。見出しの下に押し出して開く
  const [usageOpen, setUsageOpen] = useState<string | null>(null);
  const usageShift = useRef<{ main: number; header: number } | null>(null);
  const toggleUsage = (next: string | null) => {
    const header = document.querySelector('.topbar')?.getBoundingClientRect().height ?? 0;
    const main = document.querySelector('main')?.getBoundingClientRect().top ?? 0;
    usageShift.current = { main, header };
    setUsageOpen(next);
  };
  // 開け閉めで上の帯の高さが変わったぶん、本文も同じだけずらす（スクロールしていると、帯の下に隠れたままになるため）
  useLayoutEffect(() => {
    const before = usageShift.current;
    usageShift.current = null;
    if (!before) return;
    const header = document.querySelector('.topbar')?.getBoundingClientRect().height ?? 0;
    const main = document.querySelector('main')?.getBoundingClientRect().top ?? 0;
    const offset = main - (before.main + header - before.header);
    if (offset) window.scrollBy(0, offset);
  }, [usageOpen]);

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
                    <UsageMeter
                      key={key}
                      id={key}
                      name={u.label ?? key}
                      u={u}
                      open={usageOpen === key}
                      onToggle={() => toggleUsage(usageOpen === key ? null : key)}
                    />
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
        {usageOpen && state.usage?.[usageOpen] && (
          <UsageDetail
            id={usageOpen}
            name={state.usage[usageOpen].label ?? usageOpen}
            u={state.usage[usageOpen]}
            onClose={() => toggleUsage(null)}
          />
        )}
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

/** 使用量の枠を、画面に出す形にそろえる */
function usageWindows(u: UsageSnapshot) {
  const clamp = (w: UsageWindow | undefined) => (w ? { ...w, percent: Math.max(0, Math.min(100, w.percent)) } : undefined);
  const session = clamp(u.session);
  const week = clamp(u.week);
  const windows = [
    session && { ...session, kind: 'session' as const, name: usageWindowLabel(session.label ?? '5時間') },
    week && { ...week, kind: 'week' as const, name: usageWindowLabel(week.label ?? '週') },
  ].filter((w) => !!w);
  return { session, week, windows };
}

/** プロバイダーの色のクラス。知らないプロバイダーは単色のアクセント */
const usageColor = (id: string) => (['claude', 'codex', 'ollama'].includes(id) ? `usage-${id}` : undefined);

/** プロバイダーごとの使用量。最後に取得できた値を出す */
function UsageMeter({ id, name, u, open, onToggle }: { id: string; name: string; u: UsageSnapshot; open: boolean; onToggle: () => void }) {
  const { session, week, windows } = usageWindows(u);
  if (!windows.length) return null;
  const summary = windows.map((w) => `${w.name} ${w.percent}%`).join('、');

  return (
    <div className={cx('usage', usageColor(id))}>
      <button
        type="button"
        className="usage-trigger"
        aria-label={`${name} の使用量: ${summary}`}
        title={session ? `${name}: ${windows[0].name} ${session.percent}%` : name}
        aria-expanded={open}
        aria-controls="usage-detail"
        onClick={onToggle}
      >
        <span className="usage-head">{name}</span>
        <UsageRings session={session?.percent} week={week?.percent} />
      </button>
    </div>
  );
}

/** 使用量の詳細。見出しの下に押し出して開く（本文には重ねない） */
function UsageDetail({ id, name, u, onClose }: { id: string; name: string; u: UsageSnapshot; onClose: () => void }) {
  const [refreshing, setRefreshing] = useState(false);

  // 開いたとき・別のプロバイダーに切り替えたときに取り直す。新しい値は change（SSE）で画面に届く
  useEffect(() => {
    setRefreshing(true);
    api
      .refreshUsage()
      .catch(() => {})
      .finally(() => setRefreshing(false));
  }, [id]);

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [onClose]);

  const { session, week, windows } = usageWindows(u);
  return (
    <section id="usage-detail" className={cx('usage-detail', usageColor(id))} aria-label={`${name} の使用量`}>
      <div className="usage-detail-inner">
        <UsageRings session={session?.percent} week={week?.percent} large />
        <div className="usage-detail-main">
          <div className="usage-pop-head">
            <strong>{name}</strong>
            {u.at && <span>更新: {ago(u.at)}{refreshing && <span className="usage-pop-refreshing"> ・更新中…</span>}</span>}
          </div>
          <div className="usage-pop-wins">
            {windows.map((w) => (
              <div key={w.kind} className="usage-pop-win">
                <div className="usage-pop-line">
                  <span className={cx('usage-key', w.kind, usageLevel(w.percent))} aria-hidden="true" />
                  <span>{w.name}</span>
                  {w.kind === 'session' && (
                    <strong className={cx(usageLevel(w.percent) === 'hot' && 'hot')}>{w.percent}%</strong>
                  )}
                  {w.kind === 'week' && <span className="sr-only">{w.percent}%</span>}
                </div>
                {w.resetsAt && w.resetsAt !== '?' && <div className="usage-pop-reset">リセット: {w.resetsAt}</div>}
              </div>
            ))}
          </div>
        </div>
        <button type="button" className="icon-btn usage-detail-close" title="閉じる" aria-label="閉じる" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
    </section>
  );
}

/** 外側が5時間枠、内側が週間枠の同心円。数字は5時間枠だけ */
function UsageRings({ session, week, large }: { session?: number; week?: number; large?: boolean }) {
  const ring = (kind: 'session' | 'week', r: number, percent: number) => (
    <g className={cx('usage-ring', kind, usageLevel(percent))}>
      <circle className="usage-track" cx="15" cy="15" r={r} />
      <circle className="usage-fill" cx="15" cy="15" r={r} pathLength={100} strokeDasharray={`${percent} 100`} />
    </g>
  );
  return (
    <span className={cx('usage-rings', large && 'large')} aria-hidden="true">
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
