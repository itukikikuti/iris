import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight, CircleCheck, Hourglass, ListTodo, Loader2, MessageCircleQuestion } from 'lucide-react';
import { RESULT_LABEL, type AppState, type ResultKind, type SessionMeta, type SessionResult, type Todo } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { AttachButton, AttachChips, useAttachments } from '../components/Attachments.tsx';
import { Markdown } from '../components/Markdown.tsx';
import { ago, cx, dateTime } from '../util.ts';

const KIND_ICON: Record<ResultKind, typeof ListTodo> = {
  question: MessageCircleQuestion,
  done: CircleCheck,
  progress: Hourglass,
};

/** テキスト欄を中身に合わせて伸ばす（幅が変わったときも測り直す） */
function useAutoGrow(value: string) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, 320)}px`;
  };
  useLayoutEffect(fit, [value]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== width) {
        width = el.clientWidth;
        fit();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return ref;
}

/** 返事が要るもの（質問）を上に。あとは新しい順 */
function order(a: SessionResult, b: SessionResult): number {
  const need = (r: SessionResult) => (r.kind === 'question' ? 0 : 1);
  return need(a) - need(b) || b.at.localeCompare(a.at);
}

export function TasksPage({ state }: { state: AppState }) {
  const sessionOf = (id: string) => state.sessions.find((s) => s.id === id);
  const results = state.results.filter((r) => sessionOf(r.sessionId));
  const fresh = results.filter((r) => !r.seen).sort(order);
  const seen = results
    .filter((r) => r.seen)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 50);
  const todos = state.todos.filter((t) => t.status === 'open').sort((a, b) => (a.due ?? '9').localeCompare(b.due ?? '9'));
  const closedTodos = state.todos.filter((t) => t.status === 'done').slice(0, 30);

  return (
    <div className="page">
      {fresh.length === 0 && todos.length === 0 && <div className="empty">いまは見るものは無い。</div>}

      {fresh.length > 0 && (
        <section className="task-group">
          <h2>
            セッションの結果 <span className="count">{fresh.length}</span>
          </h2>
          {fresh.map((r) => (
            <ResultCard key={r.sessionId} result={r} session={sessionOf(r.sessionId)!} />
          ))}
        </section>
      )}

      {todos.length > 0 && (
        <section className="task-group">
          <h2>
            あなたのToDo <span className="count">{todos.length}</span>
          </h2>
          {todos.map((t) => (
            <TodoCard key={t.id} todo={t} session={sessionOf(t.sessionId)} />
          ))}
        </section>
      )}

      {seen.length > 0 && (
        <details className="closed-tasks">
          <summary>
            <ChevronRight className="chev" size={14} /> 確認したもの
          </summary>
          {seen.map((r) => (
            <ResultCard key={r.sessionId} result={r} session={sessionOf(r.sessionId)!} />
          ))}
        </details>
      )}

      {closedTodos.length > 0 && (
        <details className="closed-tasks">
          <summary>
            <ChevronRight className="chev" size={14} /> 済んだToDo
          </summary>
          {closedTodos.map((t) => (
            <div key={t.id} className="closed-task">
              <ListTodo size={14} />
              <div>
                <div className="closed-title">{t.title}</div>
                <div className="muted small">
                  {t.answer} · {ago(t.closedAt)}
                </div>
              </div>
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

function SessionChip({ session }: { session: SessionMeta }) {
  return (
    <a className="session-chip" href={`#/sessions/${session.id}`}>
      {session.status === 'running' ? <Loader2 className="spin" size={12} /> : <span className={`status-dot ${session.status}`} />}
      {session.title}
    </a>
  );
}

/** あるセッションの最新の結果。返事はそのセッションに届く */
function ResultCard({ result, session }: { result: SessionResult; session: SessionMeta }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const up = useAttachments();
  const ref = useAutoGrow(text);
  const Icon = KIND_ICON[result.kind];
  const ready = Boolean(text.trim() || up.files.length);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr('');
    try {
      await fn();
      setText('');
      up.clear();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const send = () => {
    if (ready && !busy && !up.busy) void run(() => api.answerResult(session.id, text, up.files.map((f) => f.path)));
  };

  return (
    <article className={cx('task-card', `kind-${result.kind}`, result.seen && 'seen')}>
      <div className="task-meta">
        <Icon size={14} /> <span>{RESULT_LABEL[result.kind]}</span>
        <span className="dot">·</span>
        <time title={dateTime(result.at)}>{ago(result.at)}</time>
        {result.auto && <span className="muted small">（セッションが出さなかったので仕組みが作った）</span>}
      </div>
      <Markdown className="task-body" text={result.body} />
      <SessionChip session={session} />

      <AttachChips up={up} />
      <div className="answer">
        <textarea
          ref={ref}
          value={text}
          rows={1}
          placeholder={result.kind === 'question' ? '返事を書く' : '返事・続きの頼み（任意）'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="answer-actions">
          <AttachButton up={up} />
          {!result.seen && (
            <button type="button" disabled={busy} onClick={() => void run(() => api.seenResult(session.id))}>
              確認した
            </button>
          )}
          <button type="button" className="primary" disabled={busy || !ready} onClick={send}>
            送る
          </button>
        </div>
      </div>
      {err && <div className="form-error">{err}</div>}
    </article>
  );
}

function TodoCard({ todo, session }: { todo: Todo; session?: SessionMeta }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const up = useAttachments();
  const ref = useAutoGrow(text);
  const overdue = todo.due && Date.parse(todo.due) < Date.now();

  const done = async () => {
    setBusy(true);
    setErr('');
    try {
      await api.finishTodo(
        todo.id,
        text,
        up.files.map((f) => f.path),
      );
      up.clear();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <article className="task-card kind-todo">
      <div className="task-meta">
        <ListTodo size={14} /> <span>あなたのToDo</span>
        <span className="dot">·</span>
        <time>{ago(todo.createdAt)}</time>
        {todo.due && <span className={cx('due', overdue && 'overdue')}>期限 {dateTime(todo.due)}</span>}
      </div>
      <h3>{todo.title}</h3>
      {todo.body && <Markdown className="task-body" text={todo.body} />}
      {session && <SessionChip session={session} />}
      <AttachChips up={up} />
      <div className="answer">
        <textarea
          ref={ref}
          value={text}
          rows={1}
          placeholder="メモ（任意。書くとセッションに届く）"
          onChange={(e) => setText(e.target.value)}
        />
        <div className="answer-actions">
          <AttachButton up={up} />
          <button type="button" className="primary" disabled={busy || up.busy} onClick={done}>
            完了
          </button>
        </div>
      </div>
      {err && <div className="form-error">{err}</div>}
    </article>
  );
}
