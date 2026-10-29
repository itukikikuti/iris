import { useEffect, useRef, useState } from 'react';
import { CircleCheck, Loader2 } from 'lucide-react';
import type { AppState } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { ago, cx } from '../util.ts';

/** iris 自身の再起動。ソースコードの変更を反映するときに、人が押す */
export function RestartSection({ state, online }: { state: AppState; online: boolean }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [log, setLog] = useState('');
  /** 確かめが通って、動いているセッションの区切り（または入り口が起き直るの）を待っている */
  const [waiting, setWaiting] = useState(false);
  /** 起き直ったとき刻（出したあと、つながりが一度切れて、またつながったら復帰とみなす） */
  const [returned, setReturned] = useState<string | null>(null);
  const wentOffline = useRef(false);

  useEffect(() => {
    if (!waiting || returned) return;
    if (!online) wentOffline.current = true;
    // 再起動が決まっていれば state.restart が残り（待ちの間）、起き直ると消える
    if (online && !state.restart && wentOffline.current) {
      wentOffline.current = false;
      setReturned(new Date().toISOString());
      setWaiting(false);
    }
  }, [waiting, online, state.restart, returned]);

  const restart = async () => {
    setReturned(null);
    if (!confirm('iris を再起動する？（動いているセッションは区切りになったところで止まり、入り口が起き直る。待っているメッセージも、起き直ったあとに届く）')) return;
    setBusy(true);
    setErr('');
    setLog('');
    try {
      const r = await api.restart();
      setLog(r.log);
      wentOffline.current = false;
      setWaiting(true);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const running = state.sessions.filter((s) => s.status === 'running').length;
  const pending = state.restart;

  return (
    <div className="restart">
      <h2>再起動</h2>
      <p className="muted small">
        iris 自身のソースコードを直したとき、反映するために押す。押すと型チェック・画面のビルド・読み込みの確認をして、通ったときだけ、動いているセッションが区切りになったところで入り口が起き直る。通らなければ再起動せず、ここに出す。
      </p>
      <div className="add-row">
        <button type="button" className="primary" disabled={busy} onClick={() => void restart()}>
          {busy && <Loader2 className="spin" size={13} />} iris を再起動する
        </button>
      </div>
      {busy && <p className="muted small">確かめている…（数分かかることがある。終わるまでこの画面を開いておく）</p>}
      {busy || waiting || returned ? null : pending ? (
        <p className="muted small">
          再起動がもう決まっている（{pending.reason}）。動いているセッション {pending.active} 件・待っているメッセージ {pending.queued} 件が区切りになったら、入り口が起き直る。
        </p>
      ) : running ? (
        <p className="muted small">動いているセッションが {running} 件ある。押すと、全部区切りになったところで再起動する。</p>
      ) : null}
      {waiting && (
        <div className="check ok">
          <Loader2 className="spin" size={13} /> 再起動を待っている（動いているセッション {running} 件{pending ? `・待っているメッセージ ${pending.queued} 件` : ''}が区切りになったら、入り口が起き直る）
        </div>
      )}
      {returned && (
        <div className="check ok">
          <CircleCheck size={13} /> 再起動して復帰した（{ago(returned)}）
        </div>
      )}
      {err && (
        <>
          <div className="form-error">{err.split('\n')[0]}</div>
          <pre className="raw-body">{err}</pre>
        </>
      )}
      {log && (
        <details>
          <summary className="muted small">確かめた記録</summary>
          <pre className="raw-body">{log}</pre>
        </details>
      )}
    </div>
  );
}