// エージェントの画面の右側に出す、ワークスペース（<データ>/teams/<名前>）のパネル（見るだけ）。
// 読むのはファイル画面と同じ API（/api/fs/list・/api/fs/read）なので、見られる範囲の判定はサーバーの files.ts のまま。
// 広い画面では会話の右に並べ（開閉は覚える）、狭い画面ではボタンで会話の上に重ねて開く。
// エージェントの動き（SSE の知らせ）があったら読み直す。知らせの届かない書き込み（作ったセッションなど）は、開いている間だけ間を空けて読み直す。

import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUp, ChevronRight, CircleAlert, ExternalLink, FolderOpen, Loader2, PanelRightClose, PanelRightOpen, RotateCw, X } from 'lucide-react';
import { api, onReconnect, onServerEvent } from '../api.ts';
import { dataRel, filesRoute, formatBytes } from '../files.ts';
import { FileView, entryIcon } from '../pages/FilesPage.tsx';
import { ago, cx, dateTime, loadPref, savePref } from '../util.ts';

/** これより広い画面では、会話の右に並べる */
const DOCK_QUERY = '(min-width: 1024px)';
const PREF_KEY = 'workspacePanel';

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

/** パネルの開閉。広い画面の開閉は覚える（最初は開く）。狭い画面では毎回閉じた状態から */
export function useWorkspacePanel() {
  const docked = useMedia(DOCK_QUERY);
  const [dockOpen, setDockOpen] = useState(() => loadPref(PREF_KEY) !== 'closed');
  const [overlayOpen, setOverlayOpen] = useState(false);
  const open = docked ? dockOpen : overlayOpen;
  const setOpen = (v: boolean) => {
    if (docked) {
      setDockOpen(v);
      savePref(PREF_KEY, v ? 'open' : 'closed');
    } else setOverlayOpen(v);
  };
  return { docked, open, setOpen, toggle: () => setOpen(!open) };
}

export type WorkspacePanelState = ReturnType<typeof useWorkspacePanel>;

/** 見出しの開閉ボタン */
export function WorkspaceToggle({ panel }: { panel: WorkspacePanelState }) {
  const label = panel.open ? 'ワークスペースを閉じる' : 'ワークスペースを開く';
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
      {panel.open ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
    </button>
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
  const closeRef = useRef<HTMLButtonElement>(null);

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

  // 重ねて開いたときは、閉じるボタンへ移り、Esc で閉じる
  useEffect(() => {
    if (!open || docked) return;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, docked]);

  // 並べて開いている間は、会話をパネルの分だけ左に寄せる
  useEffect(() => {
    if (!open || !docked) return;
    const el = document.documentElement;
    el.classList.add('ws-docked');
    return () => el.classList.remove('ws-docked');
  }, [open, docked]);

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
            <button
              type="button"
              key={e.name}
              className={cx('list-row', 'files-row', e.dir && 'is-dir')}
              onClick={() => setSub(join(sub, e.name))}
            >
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
    <>
      {!docked && <div className="ws-backdrop" onClick={() => setOpen(false)} aria-hidden="true" />}
      <aside
        id="workspace-panel"
        className={cx('ws-panel', docked ? 'is-docked' : 'is-overlay')}
        aria-label="ワークスペース"
        role={docked ? 'complementary' : 'dialog'}
        aria-modal={docked ? undefined : true}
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
          <button
            ref={closeRef}
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            aria-label="閉じる"
            title="閉じる"
            onClick={() => setOpen(false)}
          >
            {docked ? <PanelRightClose size={16} /> : <X size={16} />}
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
      </aside>
    </>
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
