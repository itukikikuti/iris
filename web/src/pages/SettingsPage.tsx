import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, Loader2, Plus, Trash2 } from 'lucide-react';
import type { CheckResult, ModelSetting, Settings } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { cx } from '../util.ts';

type Kind = 'ollama' | 'claude';

/** 画面で編集するための形 */
interface Row {
  key: number;
  id: string;
  label: string;
  kind: Kind;
  model: string;
}

let nextKey = 1;
const toRow = (m: ModelSetting): Row => ({ key: nextKey++, id: m.id, label: m.label, kind: m.ollama !== undefined ? 'ollama' : 'claude', model: m.ollama ?? m.claude ?? '' });
const toModel = (r: Row): ModelSetting => (r.kind === 'ollama' ? { id: r.id, label: r.label, ollama: r.model.trim() } : { id: r.id, label: r.label, claude: r.model.trim() });

function newId(rows: Row[], hint: string): string {
  let id = hint;
  for (let i = 2; rows.some((r) => r.id === id); i++) id = `${hint}-${i}`;
  return id;
}

type Check = CheckResult | 'busy' | undefined;
const failed = (e: unknown): CheckResult => ({ ok: false, message: (e as Error).message });

function Result({ r }: { r: Check }) {
  if (!r) return null;
  if (r === 'busy') return <span className="check busy"><Loader2 className="spin" size={13} /> 確かめています…</span>;
  return (
    <span className={cx('check', r.ok ? 'ok' : 'ng')}>
      {r.ok ? <CircleCheck size={13} /> : <CircleAlert size={13} />} {r.message}
    </span>
  );
}

export function SettingsPage() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const [host, setHost] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [defaultId, setDefaultId] = useState('');
  const [checks, setChecks] = useState<Record<string, Check>>({});

  const apply = (s: Settings) => {
    setHost(s.ollamaHost);
    setRows(s.models.map(toRow));
    setDefaultId(s.defaultModelId);
  };
  useEffect(() => {
    if (settings.data) apply(settings.data);
  }, [settings.data]);

  const save = useMutation({
    mutationFn: () =>
      api.saveSettings({ ollamaHost: host, models: rows.map(toModel), defaultModelId: defaultId }),
    onSuccess: (s) => {
      qc.setQueryData(['settings'], s);
      setChecks({});
    },
  });

  const check = async (key: string, run: () => Promise<CheckResult>) => {
    setChecks((c) => ({ ...c, [key]: 'busy' }));
    const r = await run().catch(failed);
    setChecks((c) => ({ ...c, [key]: r }));
  };

  const update = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  if (!settings.data) return <div className="page">{settings.error ? <div className="error-box">{settings.error.message}</div> : <div className="loading-inline">読み込み中…</div>}</div>;

  return (
    <div className="page settings">
      <ClaudeToken />

      <h2>Ollama</h2>
      <div className="card">
        <label className="field">
          <span>接続先</span>
          <div className="field-row">
            <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="http://127.0.0.1:11434" />
            <button type="button" onClick={() => check('host', () => api.checkOllama(host))}>確かめる</button>
          </div>
        </label>
        <Result r={checks.host} />
        <p className="muted small">クラウドモデル（〜:cloud）を使うには、Ollama が動いているマシンで一度 <code>ollama signin</code> が必要。</p>
      </div>

      <h2>セッションのモデル</h2>
      <div className="card models">
        {rows.map((r) => (
          <div key={r.key} className="model-row">
            <div className="model-head">
              <label className="radio" title="メインを初めて始めるときと、メインがモデルを指定せずに作るセッションが使う">
                <input type="radio" name="default" checked={defaultId === r.id} onChange={() => setDefaultId(r.id)} /> 既定
              </label>
              <input className="model-label" value={r.label} onChange={(e) => update(r.key, { label: e.target.value })} placeholder="表示名" />
              <button type="button" className="icon-btn" onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))} title="消す">
                <Trash2 size={15} />
              </button>
            </div>
            <div className="field-row">
              <select value={r.kind} onChange={(e) => update(r.key, { kind: e.target.value as Kind })}>
                <option value="ollama">Ollama</option>
                <option value="claude">Claude</option>
              </select>
              <input
                value={r.model}
                onChange={(e) => update(r.key, { model: e.target.value })}
                placeholder={r.kind === 'ollama' ? 'モデル名（例: deepseek-v4.1-flash:cloud）' : 'モデル（空なら既定。例: opus）'}
              />
              <button type="button" disabled={r.kind === 'ollama' && !r.model.trim()} onClick={() => check(`m${r.key}`, () => api.checkModel(toModel(r), host))}>
                確かめる
              </button>
            </div>
            <Result r={checks[`m${r.key}`]} />
          </div>
        ))}
        <div className="add-row">
          <button type="button" onClick={() => setRows((rs) => [...rs, { key: nextKey++, id: newId(rs, 'ollama'), label: 'Ollama: ', kind: 'ollama', model: '' }])}>
            <Plus size={14} /> Ollama のモデル
          </button>
          <button type="button" onClick={() => setRows((rs) => [...rs, { key: nextKey++, id: newId(rs, 'claude'), label: 'Claude', kind: 'claude', model: '' }])}>
            <Plus size={14} /> Claude のモデル
          </button>
        </div>
      </div>

      <div className="save-bar">
        {save.isError && <span className="check ng">{save.error.message}</span>}
        {save.isSuccess && <span className="check ok">保存した。次に動くセッションから使われる。</span>}
        <button type="button" className="primary" onClick={() => save.mutate()} disabled={save.isPending}>
          {save.isPending ? '保存中…' : '保存する'}
        </button>
      </div>
    </div>
  );
}

/** Claude のトークン。iris の中のセッションと、機器の上のセッションが使う。書くだけで、中身は画面に戻らない */
function ClaudeToken() {
  const qc = useQueryClient();
  const secrets = useQuery({ queryKey: ['secrets'], queryFn: api.secrets });
  const [token, setToken] = useState('');
  const save = useMutation({
    mutationFn: (t: string) => api.setClaudeToken(t),
    onSuccess: (s) => {
      qc.setQueryData(['secrets'], s);
      setToken('');
    },
  });
  const isSet = secrets.data?.claudeToken;
  return (
    <>
      <h2>Claude のトークン</h2>
      <div className="card">
        <label className="field">
          <span>{isSet ? '登録してある（変えるときだけ入れ直す）' : 'まだ無い'}</span>
          <div className="field-row">
            <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="sk-ant-oat01-…" autoComplete="off" />
            <button type="button" className="primary" disabled={!token.trim() || save.isPending} onClick={() => save.mutate(token)}>
              登録する
            </button>
            {isSet && (
              <button type="button" disabled={save.isPending} onClick={() => confirm('トークンを消す？') && save.mutate('')}>
                消す
              </button>
            )}
          </div>
        </label>
        {save.isError && <span className="check ng">{save.error.message}</span>}
        <p className="muted small">
          Claude Code の入ったマシンで一度 <code>claude setup-token</code> を実行すると作れる（1年もつ）。iris の中で動くセッションがこれを使い、機器には「機器」の画面の「トークンを配る」で置く。
          変えたら、機器にも配り直す。
        </p>
      </div>
    </>
  );
}
