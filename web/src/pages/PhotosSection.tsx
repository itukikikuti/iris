import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api.ts';

/** Google フォト：OAuth で認可して、Picker で選んだ写真だけを取り込む */
export function PhotosSection() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['photos'],
    queryFn: api.photos,
    // 選ぶのを待っている間と取り込み中は、進み具合を見に行く
    refetchInterval: (query) => (['waiting', 'downloading'].includes(query.state.data?.job?.status ?? '') ? 2500 : false),
  });
  const p = q.data;
  const [clientId, setClientId] = useState<string | null>(null);
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const redirectUri = `${location.origin}/api/photos/callback`;

  const run = async (fn: () => Promise<unknown>) => {
    setError('');
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ['photos'] });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const job = p?.job;
  const busy = job?.status === 'waiting' || job?.status === 'downloading';

  return (
    <div className="photos">
      <h2>Google フォト</h2>
      <p className="muted small">
        写真を選んで取り込む。選んだものだけが iris に渡る（アルバム全体は見えない）。取り込んだ写真は ~/.iris/photos/ に置かれる。
      </p>
      <div className="card setup">
        <p className="small">
          リダイレクト URI（Google Cloud に登録するもの）: <code>{redirectUri}</code>
        </p>
        <div className="field">
          <input placeholder="クライアントID" value={clientId ?? p?.clientId ?? ''} onChange={(e) => setClientId(e.target.value)} autoComplete="off" />
        </div>
        <div className="field-row">
          <input
            type="password"
            placeholder={p?.secretSet ? 'クライアントシークレット（保存済み。変えるときだけ入れる）' : 'クライアントシークレット'}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            autoComplete="new-password"
          />
          <button
            type="button"
            disabled={!(clientId ?? p?.clientId) || (!secret && !p?.secretSet)}
            onClick={() =>
              void run(async () => {
                await api.photosCredentials(clientId ?? p?.clientId ?? '', secret);
                setSecret('');
                setClientId(null);
              })
            }
          >
            保存
          </button>
        </div>

        <div className="field-row">
          <span className={p?.authorized ? '' : 'muted'}>
            {p?.authorized
              ? `認可済み${p.testExpiresAt ? `（テスト状態のアプリは ${new Date(p.testExpiresAt).toLocaleDateString('ja-JP')} ごろ切れる）` : ''}`
              : p?.expired
                ? '認可が切れた。もう一度認可して'
                : '未認可'}
          </span>
          <button
            type="button"
            disabled={!p?.clientIdSet || !p?.secretSet}
            onClick={() =>
              void run(async () => {
                const { url } = await api.photosAuthUrl(location.origin);
                location.href = url;
              })
            }
          >
            {p?.authorized ? '認可し直す' : '認可する'}
          </button>
          {p?.authorized && (
            <button type="button" onClick={() => void run(api.photosDisconnect)}>
              認可を外す
            </button>
          )}
        </div>

        <div className="field-row">
          <button type="button" className="primary" disabled={!p?.authorized || busy} onClick={() => {
                // ポップアップに止められないよう、先に空のタブを開いておく
                const w = window.open('', '_blank');
                void run(async () => {
                  try {
                    const j = await api.photosPick();
                    if (w && j.pickerUri) w.location.href = j.pickerUri;
                  } catch (e) {
                    w?.close();
                    throw e;
                  }
                });
              }}>
            写真を選ぶ
          </button>
          {job && <span className="small">{job.status === 'downloading' && job.total ? `取り込み中 ${job.saved}/${job.total}` : job.message}</span>}
        </div>
        {job?.status === 'waiting' && job.pickerUri && (
          <p className="small">
            開かなかったら <a href={job.pickerUri} target="_blank" rel="noreferrer">こちら</a>
          </p>
        )}
        {job?.status === 'done' && job.dir && <p className="small">置き場所: <code>{job.dir}</code></p>}
        {error && <p className="is-error small">{error}</p>}
        {p?.imported && p.imported.length > 0 && (
          <details>
            <summary>取り込み済み（{p.imported.length}回分）</summary>
            <pre className="raw-body">{p.imported.map((s) => `${s.dir}（${s.files.length}件）`).join('\n')}</pre>
          </details>
        )}
      </div>
    </div>
  );
}
