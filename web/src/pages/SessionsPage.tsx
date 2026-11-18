import { ChevronRight, CircleAlert, Layers, MessageCircleQuestion } from 'lucide-react';
import { RESULT_LABEL, type AppState, type SessionMeta, type SessionResult } from '../../../shared/types.ts';
import { ago, cx, dateTime, leadOf, plainFirstLine } from '../util.ts';

/** メインかエージェントが作ったセッションの一覧 */
export function SessionsPage({ state }: { state: AppState }) {
  const resultOf = (id: string) => state.results.find((r) => r.sessionId === id);
  const modelLabel = (id: string) => state.models.find((m) => m.id === id)?.label ?? id;
  const deviceLabel = (s: SessionMeta) => (s.deviceId ? state.devices.find((d) => d.id === s.deviceId)?.label ?? s.deviceId : undefined);
  const running = state.sessions.filter((s) => s.status === 'running');
  const needsAction = (s: SessionMeta) => {
    const r = resultOf(s.id);
    return s.status === 'error' || (r?.kind === 'question' && !r.seen);
  };
  const attention = state.sessions.filter((s) => s.status !== 'running' && needsAction(s));
  const rest = state.sessions.filter((s) => s.status !== 'running' && !needsAction(s));
  const row = (s: SessionMeta) => (
    <SessionRow key={s.id} s={s} result={resultOf(s.id)} model={modelLabel(s.modelId)} device={deviceLabel(s)} creator={leadOf(state, s.parentId)?.name} />
  );

  return (
    <div className="page sessions-page">
      <div className="page-head">
        <h1 className="page-title">セッション</h1>
        {state.sessions.length > 0 && (
          <span className="page-head-meta">
            {running.length > 0 && `実行中 ${running.length} 件 · `}全 {state.sessions.length} 件
          </span>
        )}
      </div>

      {state.sessions.length === 0 && (
        <div className="empty-state">
          <div className="empty-state-icon">
            <Layers size={22} aria-hidden="true" />
          </div>
          <p className="empty-state-title">セッションはまだありません</p>
          <p className="empty-state-desc">メインやエージェントに依頼すると、ここに表示されます。</p>
        </div>
      )}

      {running.length > 0 && (
        <section aria-labelledby="sessions-running">
          <h2 id="sessions-running" className="group-title">
            実行中 <span className="count">{running.length}</span>
          </h2>
          <div className="card card-flush session-list">{running.map(row)}</div>
        </section>
      )}

      {attention.length > 0 && (
        <section aria-labelledby="sessions-attention">
          <h2 id="sessions-attention" className="group-title">
            要対応 <span className="count">{attention.length}</span>
          </h2>
          <div className="card card-flush session-list">{attention.map(row)}</div>
        </section>
      )}

      {rest.length > 0 && (
        <section aria-labelledby="sessions-rest">
          <h2 id="sessions-rest" className="group-title">
            {running.length + attention.length > 0 ? 'その他' : 'すべて'} <span className="count">{rest.length}</span>
          </h2>
          <div className="card card-flush session-list">{rest.map(row)}</div>
        </section>
      )}
    </div>
  );
}

type SessionState = 'running' | 'error' | 'waiting' | 'stopped' | 'idle';

/** セッションの状態（waiting は返信待ちの質問があるか） */
export const sessionState = (s: SessionMeta, waiting: boolean): SessionState =>
  s.status === 'running' ? 'running' : s.status === 'error' ? 'error' : waiting ? 'waiting' : s.status === 'stopped' ? 'stopped' : 'idle';

/** セッションの状態のバッジ（会話の見出しとセッション一覧） */
export function StatusBadge({ state }: { state: SessionState }) {
  if (state === 'running')
    return (
      <span className="badge badge-ok">
        <span className="pulse-dot" aria-hidden="true" />
        実行中
      </span>
    );
  if (state === 'error')
    return (
      <span className="badge badge-err">
        <CircleAlert size={12} aria-hidden="true" />
        エラー
      </span>
    );
  if (state === 'waiting')
    return (
      <span className="badge badge-accent">
        <MessageCircleQuestion size={12} aria-hidden="true" />
        返信待ち
      </span>
    );
  return <span className="badge badge-neutral">{state === 'stopped' ? '停止' : '待機中'}</span>;
}

function SessionRow({ s, result, model, device, creator }: { s: SessionMeta; result?: SessionResult; model: string; device?: string; creator?: string }) {
  const waiting = s.status !== 'running' && result?.kind === 'question' && !result.seen;
  const sub =
    s.status === 'error'
      ? s.lastError
      : waiting
        ? plainFirstLine(result!.body)
        : s.summary ?? (result ? `${RESULT_LABEL[result.kind]}: ${plainFirstLine(result.body)}` : undefined);
  const state = sessionState(s, waiting);
  return (
    <a className={cx('list-row session-row', `is-${state}`)} href={`#/sessions/${s.id}`}>
      <span className="session-dot" aria-hidden="true" />
      <span className="list-row-main">
        <span className="session-row-head">
          <span className="session-row-title">{s.title}</span>
          {state !== 'idle' && <StatusBadge state={state} />}
        </span>
        {sub && <span className={cx('session-row-sub', state === 'error' && 'is-error')}>{sub}</span>}
        <span className="session-row-meta">
          {creator && (
            <>
              <span className="truncate session-row-creator" title="作成">{creator}</span>
              <span className="dot">·</span>
            </>
          )}
          <span className="truncate">{model}</span>
          {device && (
            <>
              <span className="dot">·</span>
              <span className="truncate" title="作業するデバイス">{device}</span>
            </>
          )}
          <span className="dot">·</span>
          <time dateTime={s.updatedAt} title={`更新: ${dateTime(s.updatedAt)}`}>
            {ago(s.updatedAt)}
          </time>
        </span>
      </span>
      <ChevronRight className="session-row-chev" size={16} aria-hidden="true" />
    </a>
  );
}
