import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  Check,
  CheckCheck,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Hourglass,
  Inbox,
  ListTodo,
  Loader2,
  MessageCircleQuestion,
  Reply,
} from 'lucide-react';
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

const KIND_BADGE: Record<ResultKind, string> = {
  question: 'badge-accent',
  done: 'badge-ok',
  progress: 'badge-info',
};

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const SEND_KEYS = IS_MAC ? '⌘ + Enter' : 'Ctrl + Enter';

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

const newest = (a: { at: string }, b: { at: string }) => b.at.localeCompare(a.at);

export function TasksPage({ state }: { state: AppState }) {
  const sessionOf = (id: string) => state.sessions.find((s) => s.id === id);
  const results = state.results.filter((r) => sessionOf(r.sessionId));
  const questions = results.filter((r) => !r.seen && r.kind === 'question').sort(newest);
  const fresh = results.filter((r) => !r.seen && r.kind !== 'question').sort(newest);
  const seen = results.filter((r) => r.seen).sort(newest).slice(0, 50);
  const todos = state.todos.filter((t) => t.status === 'open').sort((a, b) => (a.due ?? '9').localeCompare(b.due ?? '9'));
  const closedTodos = state.todos.filter((t) => t.status === 'done').slice(0, 30);
  const actionCount = questions.length + todos.length;
  const nothing = !actionCount && !fresh.length;

  return (
    <div className="page tasks-page">
      <div className="page-head">
        <h1 className="page-title">タスク</h1>
        {actionCount > 0 && <span className="page-head-meta">要対応 {actionCount} 件</span>}
      </div>

      {nothing && (
        <div className="empty-state">
          <div className="empty-state-icon">
            <Inbox size={22} aria-hidden="true" />
          </div>
          <p className="empty-state-title">{seen.length || closedTodos.length ? '対応が必要なタスクはありません' : 'タスクはまだありません'}</p>
          <p className="empty-state-desc">セッションから質問や結果が届くと、ここに表示されます。</p>
        </div>
      )}

      {actionCount > 0 && (
        <section className="task-group" aria-labelledby="tasks-action">
          <h2 id="tasks-action" className="group-title">
            返信が必要 <span className="count">{actionCount}</span>
          </h2>
          {questions.map((r) => (
            <ResultCard key={r.sessionId} result={r} session={sessionOf(r.sessionId)!} />
          ))}
          {todos.map((t) => (
            <TodoCard key={t.id} todo={t} session={sessionOf(t.sessionId)} />
          ))}
        </section>
      )}

      {fresh.length > 0 && (
        <section className="task-group" aria-labelledby="tasks-fresh">
          <h2 id="tasks-fresh" className="group-title">
            未確認の結果 <span className="count">{fresh.length}</span>
          </h2>
          {fresh.map((r) => (
            <ResultCard key={r.sessionId} result={r} session={sessionOf(r.sessionId)!} />
          ))}
        </section>
      )}

      {seen.length > 0 && (
        <details className="closed-tasks">
          <summary>
            <ChevronRight className="chev" size={14} aria-hidden="true" />
            確認済みの結果 <span className="count">{seen.length}</span>
          </summary>
          <div className="closed-body">
            {seen.map((r) => (
              <ResultCard key={r.sessionId} result={r} session={sessionOf(r.sessionId)!} />
            ))}
          </div>
        </details>
      )}

      {closedTodos.length > 0 && (
        <details className="closed-tasks">
          <summary>
            <ChevronRight className="chev" size={14} aria-hidden="true" />
            完了した ToDo <span className="count">{closedTodos.length}</span>
          </summary>
          <div className="card card-flush closed-body">
            {closedTodos.map((t) => (
              <div key={t.id} className="list-row closed-todo">
                <span className="list-row-icon closed-todo-icon">
                  <CircleCheck size={16} aria-hidden="true" />
                </span>
                <div className="list-row-main">
                  <div className="list-row-title">{t.title}</div>
                  <div className="list-row-desc">
                    {t.answer && t.answer !== '完了' && <span className="closed-todo-answer">{t.answer}</span>}
                    <time dateTime={t.closedAt} title={dateTime(t.closedAt)}>
                      {ago(t.closedAt)}に完了
                    </time>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function SessionLink({ session }: { session: SessionMeta }) {
  return (
    <a className="task-session" href={`#/sessions/${session.id}`} title={`セッション: ${session.title}`}>
      <span className={cx('status-dot', session.status)} aria-hidden="true" />
      <span className="truncate">{session.title}</span>
    </a>
  );
}

/** 返信の入力欄（添付可）。actions は送信ボタンの左に並べる */
function ReplyForm({
  placeholder,
  submitLabel,
  submitIcon,
  allowEmpty = false,
  autoFocus = false,
  hint,
  actions,
  onSubmit,
}: {
  placeholder: string;
  submitLabel: string;
  submitIcon?: ReactNode;
  allowEmpty?: boolean;
  autoFocus?: boolean;
  hint?: string;
  actions?: (busy: boolean) => ReactNode;
  onSubmit: (text: string, files: string[]) => Promise<unknown>;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const up = useAttachments();
  const ref = useAutoGrow(text);
  const ready = allowEmpty || Boolean(text.trim() || up.files.length);

  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus, ref]);

  const send = async () => {
    if (!ready || busy || up.busy) return;
    setBusy(true);
    setErr('');
    try {
      await onSubmit(
        text,
        up.files.map((f) => f.path),
      );
      setText('');
      up.clear();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="reply-form">
      <div className="reply-field">
        <AttachChips up={up} />
        <textarea
          ref={ref}
          className="reply-input"
          value={text}
          rows={1}
          aria-label={placeholder}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void send();
            }
          }}
        />
      </div>
      <div className="reply-actions">
        <AttachButton up={up} />
        {hint && <span className="reply-hint">{hint}</span>}
        <span className="spacer" />
        {actions?.(busy)}
        <button type="button" className="btn btn-primary btn-sm" disabled={!ready || busy || up.busy} onClick={send} title={`${submitLabel}（${SEND_KEYS}）`}>
          {busy ? <Loader2 className="spin" size={14} aria-hidden="true" /> : submitIcon}
          {submitLabel}
        </button>
      </div>
      {err && (
        <div className="form-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          {submitLabel === '完了' ? '完了にできませんでした' : '送信できませんでした'}: {err}
        </div>
      )}
    </div>
  );
}

/** あるセッションの最新の結果。返信はそのセッションに届く */
function ResultCard({ result, session }: { result: SessionResult; session: SessionMeta }) {
  const isQuestion = result.kind === 'question';
  const needsReply = isQuestion && !result.seen;
  const [replying, setReplying] = useState(false);
  const [marking, setMarking] = useState(false);
  const [err, setErr] = useState('');
  const Icon = KIND_ICON[result.kind];

  const markSeen = async () => {
    setMarking(true);
    setErr('');
    try {
      await api.seenResult(session.id);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setMarking(false);
    }
  };
  const seenButton = (busy: boolean) =>
    !result.seen && (
      <button type="button" className="btn btn-ghost btn-sm" disabled={busy || marking} onClick={markSeen}>
        {marking ? <Loader2 className="spin" size={14} aria-hidden="true" /> : <CheckCheck size={14} aria-hidden="true" />}
        確認済みにする
      </button>
    );

  return (
    <article className={cx('task-card', `kind-${result.kind}`, needsReply && 'needs-action', result.seen && 'seen')}>
      <div className="task-head">
        <span className={cx('badge', KIND_BADGE[result.kind])}>
          <Icon size={12} aria-hidden="true" />
          {RESULT_LABEL[result.kind]}
        </span>
        {result.auto && (
          <span className="badge badge-neutral" title="セッションが結果を送信しなかったため、自動で作成されました">
            自動
          </span>
        )}
        <SessionLink session={session} />
        <span className="spacer" />
        <time className="task-time" dateTime={result.at} title={dateTime(result.at)}>
          {ago(result.at)}
        </time>
      </div>
      <Markdown className="task-body" text={result.body} />

      {needsReply || replying ? (
        <ReplyForm
          placeholder={isQuestion ? '返信を入力' : '返信や追加の依頼を入力'}
          submitLabel="送信"
          autoFocus={replying}
          actions={(busy) => (
            <>
              {replying && !needsReply && (
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setReplying(false)}>
                  キャンセル
                </button>
              )}
              {needsReply && seenButton(busy)}
            </>
          )}
          onSubmit={(text, files) => api.answerResult(session.id, text, files)}
        />
      ) : (
        <div className="task-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setReplying(true)}>
            <Reply size={14} aria-hidden="true" />
            返信
          </button>
          {seenButton(false)}
        </div>
      )}
      {err && (
        <div className="form-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          確認済みにできませんでした: {err}
        </div>
      )}
    </article>
  );
}

function TodoCard({ todo, session }: { todo: Todo; session?: SessionMeta }) {
  const [checking, setChecking] = useState(false);
  const [err, setErr] = useState('');
  const overdue = !!todo.due && Date.parse(todo.due) < Date.now();

  const quickDone = async () => {
    setChecking(true);
    setErr('');
    try {
      await api.finishTodo(todo.id, '', []);
    } catch (e) {
      setErr((e as Error).message);
      setChecking(false);
    }
  };

  return (
    <article className={cx('task-card kind-todo needs-action', overdue && 'overdue')}>
      <div className="task-head">
        <span className="badge badge-warn">
          <ListTodo size={12} aria-hidden="true" />
          ToDo
        </span>
        {session && <SessionLink session={session} />}
        <span className="spacer" />
        {todo.due ? (
          <span className={cx('task-due', overdue && 'is-overdue')} title={dateTime(todo.due)}>
            {overdue ? '期限切れ' : '期限'}: {dateTime(todo.due)}
          </span>
        ) : (
          <time className="task-time" dateTime={todo.createdAt} title={dateTime(todo.createdAt)}>
            {ago(todo.createdAt)}
          </time>
        )}
      </div>
      <div className="todo-title-row">
        <button type="button" className="todo-check" disabled={checking} onClick={quickDone} aria-label={`「${todo.title}」を完了にする`} title="完了にする">
          {checking ? <Loader2 className="spin" size={13} aria-hidden="true" /> : <Check size={13} strokeWidth={3} aria-hidden="true" />}
        </button>
        <h3 className="todo-title">{todo.title}</h3>
      </div>
      {todo.body && <Markdown className="task-body" text={todo.body} />}
      <ReplyForm
        placeholder="メモを入力（任意）"
        submitLabel="完了"
        submitIcon={<Check size={14} aria-hidden="true" />}
        allowEmpty
        hint="メモはセッションに送信されます"
        onSubmit={(text, files) => api.finishTodo(todo.id, text, files)}
      />
      {err && (
        <div className="form-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          完了にできませんでした: {err}
        </div>
      )}
    </article>
  );
}
