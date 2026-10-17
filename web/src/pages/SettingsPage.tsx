import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, Loader2, Plus, Trash2 } from 'lucide-react';
import type { CheckResult, ModelSetting, Settings } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { cx } from '../util.ts';


/** 画面で編集するための形 */
interface Row {
  key: number;
  id: string;
  label: string;
  kind: string;
  model: string;
}

let nextKey = 1;
const toRow = (m: ModelSetting): Row => ({ key: nextKey++, id: m.id, label: m.label, kind: m.kind, model: m.name });
const toModel = (r: Row): ModelSetting => ({ id: r.id, label: r.label, kind: r.kind, name: r.model.trim() });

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
  // モデルの種類は、プラグインが出すもの（入れているかも添える）
  const plugins = useQuery({ queryKey: ['plugins'], queryFn: api.plugins });
  const kinds = (plugins.data ?? []).flatMap((p) => p.kinds.map((k) => ({ ...k, enabled: p.enabled, label: k.label === p.label ? k.label : `${k.label}（${p.label}）` })));
  const kindOf = (key: string) => kinds.find((k) => k.key === key);

  if (!settings.data) return <div className="page">{settings.error ? <div className="error-box">{settings.error.message}</div> : <div className="loading-inline">読み込み中…</div>}</div>;

  return (
    <div className="page settings">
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
              <select value={r.kind} onChange={(e) => update(r.key, { kind: e.target.value })}>
                {/* 種類はプラグインが出す。入れていないプラグインの種類も、選べるが動かない */}
                {kinds.map((k) => (
                  <option key={k.key} value={k.key}>
                    {k.label}
                    {k.enabled ? '' : '（プラグインを入れていない）'}
                  </option>
                ))}
                {!kinds.some((k) => k.key === r.kind) && <option value={r.kind}>{r.kind}（プラグインが無い）</option>}
              </select>
              <input value={r.model} onChange={(e) => update(r.key, { model: e.target.value })} placeholder={kindOf(r.kind)?.placeholder ?? 'モデル'} />
              <button
                type="button"
                disabled={kindOf(r.kind)?.nameOptional === false && !r.model.trim()}
                onClick={() => check(`m${r.key}`, () => api.checkModel(toModel(r), host))}
              >
                確かめる
              </button>
            </div>
            <Result r={checks[`m${r.key}`]} />
          </div>
        ))}
        <div className="add-row">
          {kinds
            .filter((k) => k.enabled)
            .map((k) => (
              <button
                key={k.key}
                type="button"
                onClick={() => setRows((rs) => [...rs, { key: nextKey++, id: newId(rs, k.key), label: k.nameOptional ? k.label : `${k.label}: `, kind: k.key, model: '' }])}
              >
                <Plus size={14} /> {k.label} のモデル
              </button>
            ))}
        </div>
        <p className="muted small">モデルの種類はプラグインが出す。種類を増やすには、プラグインの画面でプラグインを入れる。</p>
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
