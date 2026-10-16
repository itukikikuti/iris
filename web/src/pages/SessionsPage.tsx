import { CircleAlert, Loader2, MessageCircleQuestion } from 'lucide-react';
import { RESULT_LABEL, type AppState, type SessionMeta, type SessionResult } from '../../../shared/types.ts';
import { ago, cx } from '../util.ts';

/** メインが作ったセッションの一覧 */
export function SessionsPage({ state }: { state: AppState }) {
  const resultOf = (id: string) => state.results.find((r) => r.sessionId === id);
  const modelLabel = (id: string) => state.models.find((m) => m.id === id)?.label ?? id;
  // 機器の上で動くものは、機器の名前も添える
  const where = (s: SessionMeta) =>
    s.deviceId ? `${state.devices.find((d) => d.id === s.deviceId)?.label ?? s.deviceId} · ${modelLabel(s.modelId)}` : modelLabel(s.modelId);
  const running = state.sessions.filter((s) => s.status === 'running');
  const rest = state.sessions.filter((s) => s.status !== 'running');

  return (
    <div className="page">
      {running.length > 0 && (
        <section>
          <h2>
            いま動いている <span className="count">{running.length}</span>
          </h2>
          <div className="session-list">
            {running.map((s) => (
              <SessionRow key={s.id} s={s} result={resultOf(s.id)} model={where(s)} />
            ))}
          </div>
        </section>
      )}

      <section>
        <h2>これまでのセッション</h2>
        {rest.length === 0 && <div className="empty">まだ無い。セッションはメインが作る。</div>}
        <div className="session-list">
          {rest.map((s) => (
            <SessionRow key={s.id} s={s} result={resultOf(s.id)} model={where(s)} />
          ))}
        </div>
      </section>
    </div>
  );
}

function SessionRow({ s, result, model }: { s: SessionMeta; result?: SessionResult; model: string }) {
  const waiting = s.status !== 'running' && result?.kind === 'question' && !result.seen;
  const sub = s.status === 'error' ? s.lastError : result ? `${RESULT_LABEL[result.kind]}：${result.body.split('\n')[0]}` : s.summary;
  return (
    <a className={cx('session-row', s.status)} href={`#/sessions/${s.id}`}>
      <span className="row-status">
        {s.status === 'running' ? (
          <Loader2 className="spin" size={15} />
        ) : s.status === 'error' ? (
          <CircleAlert size={15} />
        ) : waiting ? (
          <MessageCircleQuestion size={15} />
        ) : (
          <span className="status-dot idle" />
        )}
      </span>
      <span className="row-main">
        <span className="row-title">{s.title}</span>
        {sub && <span className={cx('row-sub', s.status === 'error' && 'is-error')}>{sub}</span>}
      </span>
      <span className="row-side">
        <time>{ago(s.updatedAt)}</time>
        <span>{model}</span>
      </span>
    </a>
  );
}
