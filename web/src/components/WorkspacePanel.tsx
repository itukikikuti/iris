// エージェントの画面に出す、ワークスペース（<データ>/teams/<名前>）のパネル（見るだけ）。ファイルを開いたまま会話を読んで入力できる。
// 読むのはファイル画面と同じ API（/api/fs/list・/api/fs/read）なので、見られる範囲の判定はサーバーの files.ts のまま。
// 広めの画面（640px 以上）では会話の右に並べ、狭い画面では上下に分ける（上にファイル、下に会話と入力欄）。
// 境目はドラッグ（マウス・タッチ）と矢印キーで動かせ、幅・高さ・開閉は画面の形（左右 / 上下）ごとに覚える。
// エージェントの動き（SSE の知らせ）があったら読み直す。知らせの届かない書き込み（作ったセッションなど）は、開いている間だけ間を空けて読み直す。

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUp,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  FolderOpen,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  PanelTopClose,
  PanelTopOpen,
  RotateCw,
} from 'lucide-react';
import { api, onReconnect, onServerEvent } from '../api.ts';
import { dataRel, filesRoute, formatBytes } from '../files.ts';
import { FileView, entryIcon } from '../pages/FilesPage.tsx';
import { ago, cx, dateTime, loadPref, savePref } from '../util.ts';

/** 会話に残す最小の幅（左右に並べるとき） */
const CONV_MIN_W = 360;
/** パネルの最小の幅 */
const PANEL_MIN_W = 260;
/** これより広い画面では左右に並べる（会話の最小幅 + パネルの最小幅 ≒ 640px） */
const DOCK_QUERY = '(min-width: 640px)';
/** 上下に分けるとき、会話（見出し・やり取り・入力欄）に残す最小の高さ */
const CONV_MIN_H = 260;
/** パネルの最小の高さ（ふだん） */
const PANEL_MIN_H = 120;
/** キーボードが出て狭いときは、ここまで縮める（パネルの見出しだけ） */
const PANEL_SQUEEZED_H = 46;
/** 矢印キー 1 回で動かす量（Shift で 4 倍） */
const KEY_STEP = 16;

const PREF_OPEN = 'workspacePanel';
const PREF_OPEN_SPLIT = 'workspacePanelSplit';
const PREF_W = 'workspacePanelWidth';
const PREF_H = 'workspacePanelHeight';

function useMedia(query: string): boolean {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatch(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return match;
}

/** パネルの開閉。左右に並べるときは最初は開く。上下に分けるときは最初は閉じる。どちらも覚える */
export function useWorkspacePanel() {
  const docked = useMedia(DOCK_QUERY);
  const [dockOpen, setDockOpen] = useState(() => loadPref(PREF_OPEN) !== 'closed');
  const [splitOpen, setSplitOpen] = useState(() => loadPref(PREF_OPEN_SPLIT) === 'open');
  const open = docked ? dockOpen : splitOpen;
  const setOpen = (v: boolean) => {
    if (docked) {
      setDockOpen(v);
      savePref(PREF_OPEN, v ? 'open' : 'closed');
    } else {
      setSplitOpen(v);
      savePref(PREF_OPEN_SPLIT, v ? 'open' : 'closed');
    }
  };
  return { docked, open, setOpen, toggle: () => setOpen(!open) };
}

export type WorkspacePanelState = ReturnType<typeof useWorkspacePanel>;

/** 見出しの開閉ボタン */
export function WorkspaceToggle({ panel }: { panel: WorkspacePanelState }) {
  const label = panel.open ? 'ワークスペースを閉じる' : 'ワークスペースを開く';
  const Icon = panel.docked ? (panel.open ? PanelRightClose : PanelRightOpen) : panel.open ? PanelTopClose : PanelTopOpen;
  return (
    <button
      type="button"
      className={cx('btn btn-ghost btn-icon ws-toggle', panel.open && 'is-open')}
      aria-label={label}
      title={label}
      aria-expanded={panel.open}
      aria-controls="workspace-panel"
      onClick={panel.toggle}
    >
      <Icon size={18} />
    </button>
  );
}

/** 画面の大きさ（キーボードが出たときに縮む visualViewport の高さ）とトップバーの高さ */
function useViewport() {
  const read = () => ({
    w: window.innerWidth,
    h: Math.round(window.visualViewport?.height ?? window.innerHeight),
    top: document.querySelector('.topbar')?.getBoundingClientRect().height ?? 53,
  });
  const [vp, setVp] = useState(read);
  useEffect(() => {
    const on = () =>
      setVp((prev) => {
        const next = read();
        return prev.w === next.w && prev.h === next.h && prev.top === next.top ? prev : next;
      });
    window.addEventListener('resize', on);
    window.visualViewport?.addEventListener('resize', on);
    const bar = document.querySelector('.topbar');
    const ro = bar ? new ResizeObserver(on) : undefined;
    if (bar) ro?.observe(bar);
    return () => {
      window.removeEventListener('resize', on);
      window.visualViewport?.removeEventListener('resize', on);
      ro?.disconnect();
    };
  }, []);
  return vp;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), Math.max(lo, hi));

const savedNumber = (key: string): number | undefined => {
  const n = Number(loadPref(key));
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/**
 * パネルの大きさ（左右なら幅、上下なら高さ）。画面の大きさに合わせて上限・下限で丸める。
 * 上下のときは、キーボードが出て画面が縮んだら、会話と入力欄が隠れないようパネルを先に縮める（覚えた高さはそのまま）
 */
function usePanelSize(docked: boolean) {
  const vp = useViewport();
  const [width, setWidth] = useState(() => savedNumber(PREF_W) ?? Math.round(clamp(window.innerWidth * 0.36, 320, 480)));
  const [height, setHeight] = useState(() => savedNumber(PREF_H) ?? Math.round(window.innerHeight * 0.4));
  const maxW = vp.w - CONV_MIN_W;
  const room = vp.h - vp.top - CONV_MIN_H;
  const w = Math.round(clamp(width, PANEL_MIN_W, maxW));
  const h = Math.round(clamp(height, PANEL_MIN_H, room));
  // 実際に使う高さ（キーボードで狭いときは見出しだけまで縮む）
  const shownH = Math.round(Math.max(PANEL_SQUEEZED_H, Math.min(h, room)));
  const size = docked ? w : h;
  const min = docked ? PANEL_MIN_W : PANEL_MIN_H;
  const max = Math.max(min, Math.round(docked ? maxW : room));
  const set = (v: number, save: boolean) => {
    const n = Math.round(clamp(v, min, max));
    if (docked) setWidth(n);
    else setHeight(n);
    if (save) savePref(docked ? PREF_W : PREF_H, String(n));
  };
  return { w, h: shownH, size, min, max, set };
}

/** 境目（ドラッグ・矢印キーで大きさを変える）。左右なら左の縁、上下なら下の縁 */
function Resizer({ docked, size, min, max, set }: { docked: boolean; size: number; min: number; max: number; set: (v: number, save: boolean) => void }) {
  const drag = useRef<{ start: number; size: number; last: number; id: number } | null>(null);
  const [active, setActive] = useState(false);
  const pos = (e: ReactPointerEvent) => (docked ? e.clientX : e.clientY);
  // 左右: 左へ動かすと広がる / 上下: 下へ動かすと高くなる
  const next = (p: number) => (docked ? drag.current!.size + (drag.current!.start - p) : drag.current!.size + (p - drag.current!.start));

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { start: pos(e), size, last: size, id: e.pointerId };
    setActive(true);
    document.documentElement.classList.add('ws-resizing');
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current || drag.current.id !== e.pointerId) return;
    drag.current.last = next(pos(e));
    set(drag.current.last, false);
  };
  const end = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current || drag.current.id !== e.pointerId) return;
    set(drag.current.last, true);
    drag.current = null;
    setActive(false);
    document.documentElement.classList.remove('ws-resizing');
  };
  useEffect(() => () => document.documentElement.classList.remove('ws-resizing'), []);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? KEY_STEP * 4 : KEY_STEP;
    const keys: Record<string, number> = docked
      ? { ArrowLeft: size + step, ArrowRight: size - step, Home: max, End: min }
      : { ArrowDown: size + step, ArrowUp: size - step, End: max, Home: min };
    if (!(e.key in keys)) return;
    e.preventDefault();
    set(keys[e.key], true);
  };

  return (
    <div
      className={cx('ws-resizer', docked ? 'ws-resizer-x' : 'ws-resizer-y', active && 'is-active')}
      role="separator"
      tabIndex={0}
      aria-orientation={docked ? 'vertical' : 'horizontal'}
      aria-label={docked ? 'ワークスペースの幅' : 'ワークスペースの高さ'}
      title={docked ? 'ドラッグで幅を変更' : 'ドラッグで高さを変更'}
      aria-valuenow={size}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-controls="workspace-panel"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onKeyDown={onKeyDown}
    >
      <span className="ws-resizer-grip" aria-hidden="true" />
    </div>
  );
}

const join = (a: string, b: string): string => (a ? `${a}/${b}` : b);
const parentOf = (rel: string): string => rel.split('/').slice(0, -1).join('/');

export function WorkspacePanel({
  panel,
  sessionId,
  name,
  cwd,
  running,
}: {
  panel: WorkspacePanelState;
  sessionId: string;
  /** エージェントの名前（パンくずの先頭） */
  name: string;
  /** ワークスペースの絶対パス */
  cwd: string | undefined;
  running: boolean;
}) {
  const qc = useQueryClient();
  // データの置き場所からの相対パス（範囲の外なら undefined。判定そのものはサーバーがする）
  const root = cwd ? dataRel(cwd) : undefined;
  // ワークスペースの中の場所（'' がワークスペースそのもの）
  const [sub, setSub] = useState('');
  const rel = root === undefined ? undefined : join(root, sub);
  const { docked, open, setOpen } = panel;
  const size = usePanelSize(docked);

  // ワークスペースの中の一覧・中身だけを読み直す（ファイル画面と同じキー）
  const refresh = () => {
    if (root === undefined) return;
    void qc.invalidateQueries({
      predicate: (q) => {
        const [kind, p] = q.queryKey as [unknown, unknown];
        return (kind === 'fs-list' || kind === 'fs-read') && typeof p === 'string' && (p === root || p.startsWith(`${root}/`));
      },
    });
  };
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // エージェントの動き（ツールの結果など）が届いたら、少し待ってから読み直す（続けて届いたら最後の後に 1 回）
  useEffect(() => {
    if (!open) return;
    let timer: number | undefined;
    const off = onServerEvent((ev) => {
      if ((ev.type !== 'session-event' && ev.type !== 'turn-start') || ev.sessionId !== sessionId) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => refreshRef.current(), 800);
    });
    const offRe = onReconnect(() => refreshRef.current());
    return () => {
      off();
      offRe();
      window.clearTimeout(timer);
    };
  }, [open, sessionId]);

  // 動き終わったときも読み直す
  useEffect(() => {
    if (open && !running) refreshRef.current();
  }, [open, running]);

  // 開いている間は、会話をパネルの分だけ空ける（左右なら右を、上下なら上を）。大きさは CSS の変数で渡す
  useEffect(() => {
    if (!open) return;
    const el = document.documentElement;
    const cls = docked ? 'ws-docked' : 'ws-split';
    el.classList.add(cls);
    return () => el.classList.remove(cls);
  }, [open, docked]);
  useEffect(() => {
    if (!open) return;
    const el = document.documentElement;
    el.style.setProperty('--ws-w', `${size.w}px`);
    el.style.setProperty('--ws-h', `${size.h}px`);
    return () => {
      el.style.removeProperty('--ws-w');
      el.style.removeProperty('--ws-h');
    };
  }, [open, size.w, size.h]);

  const poll = running ? 10_000 : 30_000;
  const info = useQuery({
    queryKey: ['fs-read', rel ?? ''],
    queryFn: () => api.fsRead(rel ?? ''),
    enabled: open && rel !== undefined,
    retry: false,
    staleTime: 2_000,
    refetchInterval: poll,
  });
  const isDir = info.data?.kind === 'dir';
  const list = useQuery({
    queryKey: ['fs-list', rel ?? ''],
    queryFn: () => api.fsList(rel ?? ''),
    enabled: open && rel !== undefined && isDir,
    retry: false,
    staleTime: 2_000,
    refetchInterval: poll,
  });

  if (!open) return null;

  const parts = sub ? sub.split('/') : [];
  const missing = !sub && info.error && /見つかりません/.test(info.error.message);

  let body: React.ReactNode;
  if (root === undefined) {
    body = <PanelError message="このワークスペースは表示できません" />;
  } else if (missing) {
    body = (
      <div className="empty-state ws-empty">
        <div className="empty-state-icon">
          <FolderOpen size={22} aria-hidden="true" />
        </div>
        <p className="empty-state-title">ワークスペースはまだありません</p>
        <p className="empty-state-desc">エージェントがファイルを作るとここに表示されます。</p>
      </div>
    );
  } else if (info.isLoading || (isDir && list.isLoading)) {
    body = (
      <div className="loading">
        <Loader2 className="spin" size={16} />
        読み込み中…
      </div>
    );
  } else if (info.error || list.error) {
    body = (
      <PanelError message={`読み込めませんでした: ${(info.error ?? list.error)?.message}`}>
        {sub && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSub('')}>
            <FolderOpen size={14} aria-hidden="true" />
            ワークスペースに戻る
          </button>
        )}
      </PanelError>
    );
  } else if (info.data && !isDir) {
    body = <FileView file={info.data} />;
  } else if (list.data) {
    const entries = list.data.entries;
    body = entries.length ? (
      <>
        <div className="card card-flush files-list ws-list">
          {entries.map((e) => (
            <button type="button" key={e.name} className={cx('list-row', 'files-row', e.dir && 'is-dir')} onClick={() => setSub(join(sub, e.name))}>
              <span className="list-row-icon" aria-hidden="true">
                {entryIcon(e)}
              </span>
              <span className="list-row-main">
                <span className="list-row-title">{e.name}</span>
              </span>
              <span className="files-row-side">
                {!e.dir && <span className="num">{formatBytes(e.size)}</span>}
                <time dateTime={e.mtime} title={dateTime(e.mtime)}>
                  {ago(e.mtime)}
                </time>
              </span>
            </button>
          ))}
        </div>
        {list.data.truncated && <p className="hint files-more">多いため、先頭の {entries.length} 件だけ表示しています。</p>}
      </>
    ) : (
      <div className="empty-state ws-empty">
        <div className="empty-state-icon">
          <FolderOpen size={22} aria-hidden="true" />
        </div>
        <p className="empty-state-title">{sub ? 'このフォルダは空です' : 'ファイルはまだありません'}</p>
      </div>
    );
  }

  const fetching = info.isFetching || list.isFetching;

  return (
    <aside
      id="workspace-panel"
      className={cx('ws-panel', docked ? 'is-docked' : 'is-split', !docked && size.h <= PANEL_SQUEEZED_H && 'is-squeezed')}
      aria-label="ワークスペース"
    >
      <div className="ws-head">
        <h2 className="ws-title">ワークスペース</h2>
        <span className="spacer" />
        <button
          type="button"
          className="btn btn-ghost btn-icon btn-sm"
          aria-label="再読み込み"
          title="再読み込み"
          disabled={root === undefined}
          onClick={refresh}
        >
          <RotateCw size={15} className={cx(fetching && 'spin')} />
        </button>
        {rel !== undefined && (
          <a className="btn btn-ghost btn-icon btn-sm" href={`#${filesRoute(rel)}`} aria-label="ファイル画面で開く" title="ファイル画面で開く">
            <ExternalLink size={15} />
          </a>
        )}
        <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="閉じる" title="閉じる" onClick={() => setOpen(false)}>
          {docked ? <PanelRightClose size={16} /> : <PanelTopClose size={16} />}
        </button>
      </div>
      <div className="ws-nav">
        {sub && (
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm ws-up"
            aria-label="上のフォルダ"
            title="上のフォルダ"
            onClick={() => setSub(parentOf(sub))}
          >
            <ArrowUp size={16} />
          </button>
        )}
        <nav className="crumbs ws-crumbs" aria-label="場所">
          <ol>
            <li>
              {parts.length ? (
                <button type="button" className="crumb crumb-root" onClick={() => setSub('')}>
                  <FolderOpen size={14} aria-hidden="true" />
                  {name}
                </button>
              ) : (
                <span className="crumb crumb-root" aria-current="page">
                  <FolderOpen size={14} aria-hidden="true" />
                  {name}
                </span>
              )}
            </li>
            {parts.map((p, i) => {
              const last = i === parts.length - 1;
              return (
                <li key={i}>
                  <ChevronRight size={14} className="crumb-sep" aria-hidden="true" />
                  {last ? (
                    <span className="crumb" aria-current="page">
                      {p}
                    </span>
                  ) : (
                    <button type="button" className="crumb" onClick={() => setSub(parts.slice(0, i + 1).join('/'))}>
                      {p}
                    </button>
                  )}
                </li>
              );
            })}
          </ol>
        </nav>
      </div>
      {info.data && !isDir && (
        <p className="files-info ws-info">
          <span className="num">{formatBytes(info.data.size)}</span>
          <span aria-hidden="true"> · </span>
          <time dateTime={info.data.mtime} title={dateTime(info.data.mtime)}>
            {ago(info.data.mtime)}
          </time>
        </p>
      )}
      <div className="ws-body">{body}</div>
      <Resizer docked={docked} size={size.size} min={size.min} max={size.max} set={size.set} />
    </aside>
  );
}

function PanelError({ message, children }: { message: string; children?: React.ReactNode }) {
  return (
    <div className="stack">
      <div className="callout callout-err" role="alert">
        <CircleAlert size={16} aria-hidden="true" />
        <div className="callout-body">{message}</div>
      </div>
      {children && <div className="btn-row">{children}</div>}
    </div>
  );
}
