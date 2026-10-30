import { useEffect, useId, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, Loader2, Trash2 } from 'lucide-react';
import type { CallSettings } from '../../../../shared/types.ts';
import { callApi } from '../../api.ts';
import { confirmDialog } from '../../components/Dialog.tsx';
import { ErrorCallout, SavedNote, useFlash } from './common.tsx';

/** 音声通話（OpenAI Realtime）の設定。API キーは預かるだけで、画面には戻さない */
export function CallSection() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['call-settings'], queryFn: callApi.settings });
  const id = useId();
  const [key, setKey] = useState('');
  const [keyError, setKeyError] = useState('');
  const [keyBusy, setKeyBusy] = useState<'save' | 'remove' | null>(null);
  const [keySaved, flashKey] = useFlash();
  const [model, setModel] = useState('');
  const [voice, setVoice] = useState('');
  const [voiceError, setVoiceError] = useState('');
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceSaved, flashVoice] = useFlash();

  const current = settings.data;
  useEffect(() => {
    if (!current) return;
    setModel(current.model);
    setVoice(current.voice);
  }, [current?.model, current?.voice]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (value: string, kind: 'save' | 'remove') => {
    setKeyBusy(kind);
    setKeyError('');
    try {
      const next = kind === 'save' ? await callApi.setKey(value) : await callApi.removeKey();
      qc.setQueryData<CallSettings>(['call-settings'], next);
      setKey('');
      if (kind === 'save') flashKey();
    } catch (e) {
      setKeyError(`${kind === 'save' ? '保存' : '削除'}できませんでした: ${(e as Error).message}`);
    } finally {
      setKeyBusy(null);
    }
  };

  const removeKey = async () => {
    if (
      await confirmDialog({
        title: 'OpenAI の API キーを削除しますか？',
        body: '削除すると、Realtime の通話は使えなくなります（ブラウザ／Whisper の通話はそのまま使えます）。',
        confirmLabel: '削除',
        danger: true,
      })
    )
      void save('', 'remove');
  };

  const saveVoice = async (e: FormEvent) => {
    e.preventDefault();
    setVoiceBusy(true);
    setVoiceError('');
    try {
      const next = await callApi.saveSettings({ model, voice });
      qc.setQueryData<CallSettings>(['call-settings'], next);
      flashVoice();
    } catch (err) {
      setVoiceError(`保存できませんでした: ${(err as Error).message}`);
    } finally {
      setVoiceBusy(false);
    }
  };

  const dirty = !!current && (model !== current.model || voice !== current.voice);

  return (
    <section className="section" aria-labelledby="settings-call">
      <div className="section-head">
        <div>
          <h2 id="settings-call" className="section-title">
            音声通話
          </h2>
          <p className="section-desc">
            OpenAI の Realtime API を使うと、声から声へ直接やり取りできます。雑談は Realtime がその場で返し、iris の記憶・調査・作業の依頼は「iris に聞く」道具を通して Claude の通話専用セッションに渡します。
          </p>
        </div>
      </div>

      {settings.error && <ErrorCallout>音声通話の設定を読み込めませんでした: {(settings.error as Error).message}</ErrorCallout>}

      <form
        className="card card-flush"
        onSubmit={(e) => {
          e.preventDefault();
          if (key.trim() && !keyBusy) void save(key, 'save');
        }}
        aria-busy={settings.isPending}
      >
        <div className="form-rows">
          <div className="form-row">
            <div className="form-row-label">
              <label htmlFor={id}>OpenAI API キー</label>
              <p className="hint">
                キーはサーバーの <code>~/.iris/secrets.json</code> にだけ保存し、画面には戻しません。ブラウザには、短時間だけ使える一時トークンだけを渡します。
              </p>
            </div>
            <div className="form-row-control">
              <div className="field-row" style={{ flex: 1 }}>
                <input
                  id={id}
                  className="input mono"
                  type="password"
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  placeholder={current?.configured ? '新しいキーに替えるときだけ入力' : 'sk-...'}
                  autoComplete="off"
                  spellCheck={false}
                />
                <button type="submit" className="btn btn-primary" disabled={!key.trim() || !!keyBusy}>
                  {keyBusy === 'save' ? <Loader2 className="spin" size={14} /> : null}
                  {keyBusy === 'save' ? '保存中…' : '保存'}
                </button>
              </div>
            </div>
          </div>
          <div className="form-row">
            <div className="form-row-label">
              <span>状態</span>
              <p className="hint">キーを設定すると、通話画面で Realtime を選べます。</p>
            </div>
            <div className="form-row-control">
              <div className="btn-row" style={{ flex: 1 }}>
                <span className={current?.configured ? 'badge badge-ok' : 'badge'}>{current?.configured ? '設定済み' : '未設定'}</span>
                {current?.configured && (
                  <button type="button" className="btn btn-danger btn-sm" disabled={!!keyBusy} onClick={() => void removeKey()}>
                    {keyBusy === 'remove' ? <Loader2 className="spin" size={14} /> : <Trash2 size={14} />}
                    削除
                  </button>
                )}
                <SavedNote show={keySaved}>保存しました</SavedNote>
              </div>
            </div>
          </div>
        </div>
        {keyError && (
          <div className="card-section">
            <p className="form-error">
              <CircleAlert size={14} />
              {keyError}
            </p>
          </div>
        )}
        <div className="card-footer">
          <p className="hint" style={{ marginRight: 'auto' }}>
            OpenAI Realtime は従量課金です。会話した時間に応じて料金がかかるので、Billing の上限を低めに設定しておくと安心です。
          </p>
        </div>
      </form>

      <form className="card card-flush" onSubmit={(e) => void saveVoice(e)} aria-busy={settings.isPending}>
        <div className="form-rows">
          <div className="form-row">
            <div className="form-row-label">
              <label htmlFor={`${id}-model`}>モデル</label>
              <p className="hint">迷ったら低コストの mini を使ってください。</p>
            </div>
            <div className="form-row-control">
              <select id={`${id}-model`} className="select" value={model} onChange={(e) => setModel(e.target.value)} disabled={settings.isPending}>
                {(current?.models ?? []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="form-row">
            <div className="form-row-label">
              <label htmlFor={`${id}-voice`}>声</label>
              <p className="hint">marin と cedar は日本語も自然です。</p>
            </div>
            <div className="form-row-control">
              <select id={`${id}-voice`} className="select" value={voice} onChange={(e) => setVoice(e.target.value)} disabled={settings.isPending}>
                {(current?.voices ?? []).map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
        {voiceError && (
          <div className="card-section">
            <p className="form-error">
              <CircleAlert size={14} />
              {voiceError}
            </p>
          </div>
        )}
        <div className="card-footer">
          <SavedNote show={voiceSaved} />
          <button type="submit" className="btn btn-primary" disabled={voiceBusy || settings.isPending || !dirty}>
            {voiceBusy && <Loader2 className="spin" size={16} />}
            {voiceBusy ? '保存中…' : '保存'}
          </button>
        </div>
      </form>
    </section>
  );
}
