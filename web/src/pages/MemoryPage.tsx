import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, RefreshCw } from 'lucide-react';
import type { AppState, RelayEntry } from '../../../shared/types.ts';
import { api, onServerEvent } from '../api.ts';
import { Markdown } from '../components/Markdown.tsx';
import { ago, cx, dateTime, loadPref, savePref } from '../util.ts';

type Tab = 'sent' | 'folder';

/** 記憶＝メインに見えているもの。メインに実際に送られた中身と、専用フォルダの中身を見せる */
export function MemoryPage({ state }: { state: AppState }) {
  const [tab, setTab] = useState<Tab>(() => (loadPref('memory-tab') === 'folder' ? 'folder' : 'sent'));
  const pick = (t: Tab) => {
    setTab(t);
    savePref('memory-tab', t);
  };
  return (
    <div className="page memory">
      <div className="subtabs">
        <button type="button" className={cx(tab === 'sent' && 'active')} onClick={() => pick('sent')}>
          送られている中身
        </button>
        <button type="button" className={cx(tab === 'folder' && 'active')} onClick={() => pick('folder')}>
          専用フォルダ
        </button>
      </div>
      {tab === 'sent' ? <Sent /> : <Folder state={state} />}
    </div>
  );
}

type View = 'raw' | 'pretty' | 'parts';

/** メインの本会話の最新の送信。中継が残したものを、そのまま見せる */
function Sent() {
  const qc = useQueryClient();
  const latest = useQuery({ queryKey: ['relay-latest'], queryFn: api.relayLatest });
  const recent = useQuery({ queryKey: ['relay-recent'], queryFn: api.relayRecent });
  const [picked, setPicked] = useState<RelayEntry | null>(null);
  const [view, setView] = useState<View>(() => (loadPref('relay-view') as View) || 'raw');

  // 新しい送信があったら取り直す
  useEffect(
    () =>
      onServerEvent((ev) => {
        if (ev.type !== 'relay') return;
        void qc.invalidateQueries({ queryKey: ['relay-latest'] });
        void qc.invalidateQueries({ queryKey: ['relay-recent'] });
      }),
    [qc],
  );

  const entry = picked ?? latest.data ?? null;
  const setV = (v: View) => {
    setView(v);
    savePref('relay-view', v);
  };

  return (
    <>
      {!entry && !latest.isLoading && <div className="empty">まだ送られていない。メインと話すと、ここに送った中身が出る。</div>}
      {entry && (
        <>
          <div className="relay-head">
            <span>
              {picked ? (entry.main ? '本会話の送信' : '付随する送信') : '本会話の最新の送信'}・{dateTime(entry.at)}（{ago(entry.at)}）
            </span>
            {entry.model && <span>{entry.model}</span>}
            {entry.messages !== undefined && <span>messages {entry.messages}件</span>}
            <span>{(entry.bytes / 1024).toFixed(1)}KB</span>
            {entry.status !== undefined && <span>HTTP {entry.status}</span>}
            {entry.error && <span className="is-error">{entry.error}</span>}
            <span className="spacer" />
            {picked && (
              <button type="button" className="link-btn" onClick={() => setPicked(null)}>
                最新に戻る
              </button>
            )}
            <div className="seg">
              {(
                [
                  ['raw', 'そのまま'],
                  ['pretty', '整形'],
                  ['parts', '区切る'],
                ] as const
              ).map(([v, label]) => (
                <button key={v} type="button" className={cx(view === v && 'active')} onClick={() => setV(v)}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <Body entry={entry} view={view} />
          <details className="part">
            <summary>ヘッダー（鍵・トークンの類は残していない）</summary>
            <pre className="raw-body">{JSON.stringify(entry.headers, null, 2)}</pre>
          </details>
        </>
      )}

      {recent.data && recent.data.length > 0 && (
        <details className="relay-recent">
          <summary>
            <ChevronRight className="chev" size={14} /> 最近の送信（題名づけなどの付随するものも）
          </summary>
          {recent.data.map((r) => (
            <button
              key={r.id}
              type="button"
              className="relay-recent-row"
              onClick={() => void api.relayEntry(r.id).then(setPicked)}
            >
              <span className="tag">{r.main ? '本会話' : '付随'}</span>
              <span>{dateTime(r.at)}</span>
              <span className="muted">{r.model}</span>
              <span className="muted">{r.messages !== undefined ? `messages ${r.messages}` : ''}</span>
              <span className="muted">{(r.bytes / 1024).toFixed(1)}KB</span>
            </button>
          ))}
        </details>
      )}
    </>
  );
}

function Body({ entry, view }: { entry: RelayEntry; view: View }) {
  const parsed = useMemo(() => {
    try {
      return JSON.parse(entry.body);
    } catch {
      return undefined;
    }
  }, [entry.body]);
  if (view === 'raw' || parsed === undefined) return <pre className="raw-body">{entry.body}</pre>;
  if (view === 'pretty') return <pre className="raw-body">{JSON.stringify(parsed, null, 2)}</pre>;
  return <Parts body={parsed} />;
}

/**
 * 本文を区切って並べる。中身の文字は変えない。
 * Claude Code（Anthropic の形）は system・tools・messages、Codex（OpenAI の Responses の形）は instructions・tools・input
 */
function Parts({ body }: { body: any }) {
  const codex = Array.isArray(body.input);
  const system: any[] = codex
    ? body.instructions
      ? [{ type: 'text', text: body.instructions }]
      : []
    : typeof body.system === 'string'
      ? [{ type: 'text', text: body.system }]
      : (body.system ?? []);
  const tools: any[] = body.tools ?? [];
  // Codex の input の1件を、messages の1件と同じ形（role と content）に寄せる
  const messages: any[] = codex
    ? body.input.map((it: any) =>
        it.type === 'message' || it.role ? { role: it.role, content: it.content } : { role: it.type, content: [it] },
      )
    : (body.messages ?? []);
  const rest = Object.fromEntries(
    Object.entries(body).filter(([k]) => !(codex ? ['instructions', 'tools', 'input'] : ['system', 'tools', 'messages']).includes(k)),
  );
  return (
    <>
      <details className="part" open>
        <summary>{codex ? 'instructions' : 'system'}（{system.length}）</summary>
        {system.map((b, k) => (
          <Block key={k} label={codex ? 'instructions' : `system[${k}]`} block={b} />
        ))}
      </details>
      <details className="part">
        <summary>tools（{tools.length}）</summary>
        {tools.map((t, k) => (
          <details key={k} className="part-block">
            <summary className="part-label">{t.name ?? `tools[${k}]`}</summary>
            <pre className="raw-body">{JSON.stringify(t, null, 2)}</pre>
          </details>
        ))}
      </details>
      <details className="part" open>
        <summary>{codex ? 'input' : 'messages'}（{messages.length}）</summary>
        {messages.map((m, k) => (
          <div key={k} className={cx('part-block', `role-${m.role}`)}>
            <div className="part-label">
              {codex ? "input" : "messages"}[{k}] {m.role}
            </div>
            {typeof m.content === 'string' ? (
              <div className="part-text">{m.content}</div>
            ) : (
              (m.content ?? []).map((b: any, j: number) => <Block key={j} label={b.type} block={b} />)
            )}
          </div>
        ))}
      </details>
      <details className="part">
        <summary>そのほかの項目</summary>
        <pre className="raw-body">{JSON.stringify(rest, null, 2)}</pre>
      </details>
    </>
  );
}

function Block({ label, block }: { label: string; block: any }) {
  // 文のかたまりは、そのまま文で見せる（Codex は input_text・output_text）
  const text =
    block?.type === 'text' || block?.type === 'input_text' || block?.type === 'output_text'
      ? block.text
      : block?.type === 'thinking'
        ? block.thinking
        : undefined;
  return (
    <div className="part-block">
      <div className="part-label">{label}</div>
      {typeof text === 'string' ? (
        <div className="part-text">{text}</div>
      ) : (
        <pre className="raw-body">{JSON.stringify(block, null, 2)}</pre>
      )}
    </div>
  );
}

/** 専用フォルダの一覧と、ファイルの中身（Markdown はそのまま表示） */
function Folder({ state }: { state: AppState }) {
  const files = useQuery({ queryKey: ['main-files'], queryFn: api.mainFiles });
  const [open, setOpen] = useState<string | null>(null);
  const file = useQuery({ queryKey: ['main-file', open], queryFn: () => api.mainFile(open!), enabled: !!open });
  const qc = useQueryClient();

  // メインのターンが終わったら（書き換えたかもしれないので）取り直す
  const mainStatus = state.main?.status;
  useEffect(() => {
    if (mainStatus === 'running') return;
    void qc.invalidateQueries({ queryKey: ['main-files'] });
    void qc.invalidateQueries({ queryKey: ['main-file'] });
  }, [qc, mainStatus]);

  const list = files.data ?? [];
  return (
    <>
      <div className="relay-head">
        <span title={state.mainDir}>{state.mainDir}</span>
        <span className="spacer" />
        <button
          type="button"
          className="icon-btn"
          title="取り直す"
          onClick={() => {
            void files.refetch();
            if (open) void file.refetch();
          }}
        >
          <RefreshCw size={14} />
        </button>
      </div>
      {list.length === 0 && !files.isLoading && <div className="empty">まだ何も無い。</div>}
      {list.length > 0 && (
        <div className="folder">
          <div className="folder-list card">
            {list.map((e) => {
              const depth = e.path.split('/').length - 1;
              const name = e.path.split('/').pop();
              return e.dir ? (
                <div key={e.path} className="dir" style={{ paddingLeft: 8 + depth * 14 }}>
                  {name}/
                </div>
              ) : (
                <button
                  key={e.path}
                  type="button"
                  className={cx(open === e.path && 'active')}
                  style={{ paddingLeft: 8 + depth * 14 }}
                  onClick={() => setOpen(e.path)}
                  title={`${e.size}バイト・${dateTime(e.mtime)}`}
                >
                  {name}
                </button>
              );
            })}
          </div>
          <div>
            {!open && <div className="muted small">ファイルを選ぶと中身が出る。</div>}
            {open && file.error && <div className="error-box">{(file.error as Error).message}</div>}
            {open && file.data && (
              <div className="card">
                <div className="muted small">
                  {file.data.path}・{ago(file.data.mtime)}
                </div>
                {/\.(md|markdown)$/i.test(open) ? <Markdown text={file.data.text} /> : <pre className="raw-body">{file.data.text}</pre>}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
