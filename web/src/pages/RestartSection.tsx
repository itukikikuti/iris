import { useEffect, useRef, useState } from 'react';
import { CircleCheck, Info, Loader2, RotateCw } from 'lucide-react';
import type { AppState } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { confirmDialog } from '../components/Dialog.tsx';
import { ago } from '../util.ts';
import { Disclosure, ErrorCallout } from './settings/common.tsx';

/** iris 自身の再起動。ソースコードの変更を反映するときに、人が押す */
export function RestartSection({ state, online }: { state: AppState; online: boolean }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [log, setLog] = useState('');
  /** チェックが通って、実行中のセッションの処理が終わる（または iris が再起動する）のを待っている */
  const [waiting, setWaiting] = useState(false);
  /** 再起動して戻ってきた時刻（一度接続が切れて、また接続できたら復帰とみなす） */
  const [returned, setReturned] = useState<string | null>(null);
  const wentOffline = useRef(false);

  useEffect(() => {
    if (!waiting || returned) return;
    if (!online) wentOffline.current = true;
    // 再起動が決まっていれば state.restart が残り（待ちの間）、再起動すると消える
    if (online && !state.restart && wentOffline.current) {
      wentOffline.current = false;
      setReturned(new Date().toISOString());
      setWaiting(false);
    }
  }, [waiting, online, state.restart, returned]);

  const running = [state.main, ...state.sessions].filter((s) => s?.status === 'running').length;
  const pending = state.restart;
  const queued = pending?.queued ?? [state.main, ...state.sessions].reduce((n, s) => n + (s?.queue?.length ?? 0), 0);

  const restart = async () => {
    if (
      !(await confirmDialog({
        title: 'iris を再起動しますか？',
        body:
          running > 0
            ? `実行中のセッション ${running} 件は、現在の処理が終わったら停止します。待機中のメッセージは再起動後に送信されます。`
            : '待機中のメッセージは再起動後に送信されます。',
        confirmLabel: '再起動',
      }))
    )
      return;
    setReturned(null);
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

  const errHead = err.split('\n')[0];
  const errMore = err.includes('\n');

  return (
    <section className="section" aria-labelledby="settings-system">
      <div className="section-head">
        <div>
          <h2 id="settings-system" className="section-title">
            システム
          </h2>
          <p className="section-desc">iris 本体の操作です。</p>
        </div>
      </div>
      <div className="card card-flush">
        <div className="system-row">
          <div className="system-row-main">
            <h3 className="system-row-title">
              iris を再起動
              {busy ? (
                <span className="badge badge-info">確認中</span>
              ) : waiting || pending ? (
                <span className="badge badge-warn">
                  <span className="pulse-dot" />
                  再起動待ち
                </span>
              ) : err ? (
                <span className="badge badge-err">エラー</span>
              ) : null}
            </h3>
            <p className="system-row-desc">ソースコードの変更を反映します。型チェックとビルドが成功した場合だけ、実行中のセッションの処理が終わってから再起動します。</p>
          </div>
          <button type="button" className="btn btn-secondary" disabled={busy || waiting} onClick={() => void restart()}>
            {busy || waiting ? <Loader2 className="spin" size={16} /> : <RotateCw size={16} />}
            {busy ? '確認中…' : waiting ? '再起動待ち' : '再起動'}
          </button>
        </div>

        <dl className="system-stats">
          <div>
            <dt>実行中のセッション</dt>
            <dd className="num">{running} 件</dd>
          </div>
          <div>
            <dt>待機中のメッセージ</dt>
            <dd className="num">{queued} 件</dd>
          </div>
        </dl>

        {(busy || waiting || returned || pending || err || log) && (
          <div className="system-status">
            {busy && (
              <div className="callout callout-info" role="status">
                <Loader2 className="spin" size={16} />
                <div className="callout-body">型チェックとビルドを確認中です。数分かかる場合があります。完了するまでこの画面を開いたままにしてください。</div>
              </div>
            )}
            {waiting && (
              <div className="callout callout-info" role="status">
                <Loader2 className="spin" size={16} />
                <div className="callout-body">
                  再起動待ち（実行中のセッション {running} 件、待機中のメッセージ {queued} 件）。処理が終わると再起動します。
                </div>
              </div>
            )}
            {!busy && !waiting && !returned && pending && (
              <div className="callout callout-info" role="status">
                <Info size={16} />
                <div className="callout-body">
                  再起動が予定されています（{pending.reason}）。実行中のセッション {pending.active} 件と待機中のメッセージ {pending.queued} 件の処理が終わると再起動します。
                </div>
              </div>
            )}
            {returned && (
              <div className="callout callout-ok" role="status">
                <CircleCheck size={16} />
                <div className="callout-body">再起動しました（{ago(returned)}）</div>
              </div>
            )}
            {err && <ErrorCallout>再起動できませんでした: {errHead}</ErrorCallout>}
            {err && errMore && (
              <Disclosure summary="エラーの詳細">
                <pre className="log-block">{err}</pre>
              </Disclosure>
            )}
            {log && (
              <Disclosure summary="チェックのログ">
                <pre className="log-block">{log}</pre>
              </Disclosure>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
