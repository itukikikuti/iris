import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, Loader2, Plus, RefreshCw, Trash2 } from 'lucide-react';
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

/** 手で入れるときの印（一覧の中に無い名前） */
const MANUAL = '\u0000manual';

/**
 * モデルの名前。プラグインが一覧を出せるなら、そこから選ぶ（一覧に無いものは手で入れる）。
 * 一覧はプラグインに聞くので少し待つ。取り直しもできる
 */
function ModelName({ kind, canList, value, placeholder, onChange }: { kind: string; canList: boolean; value: string; placeholder: string; onChange: (v: string) => void }) {
  const list = useQuery({ queryKey: ['model-choices', kind], queryFn: () => api.listModels(kind), enabled: canList, staleTime: 10 * 60_000, retry: false });
  const [manual, setManual] = useState(false);
  const choices = list.data?.ok ? list.data.models : [];
  const inList = choices.some((c) => c.name === value);
  const showSelect = canList && choices.length > 0;
  const showInput = !showSelect || manual || !inList;

  return (
    <>
      {showSelect && (
        <select
          value={!manual && inList ? value : MANUAL}
          onChange={(e) => {
            if (e.target.value === MANUAL) setManual(true);
            else {
              setManual(false);
              onChange(e.target.value);
            }
          }}
        >
          {choices.map((c) => (
            <option key={c.name || '(default)'} value={c.name} title={c.description}>
              {c.label}
              {c.name && c.name !== c.label ? `（${c.name}）` : ''}
            </option>
          ))}
          <option value={MANUAL}>手で入れる…</option>
        </select>
      )}
      {showInput && <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />}
      {canList && (
        <button type="button" className="icon-btn" title={list.isFetching ? '一覧を取っている' : 'モデルの一覧を取り直す'} disabled={list.isFetching} onClick={() => void list.refetch()}>
          {list.isFetching ? <Loader2 className="spin" size={14} /> : <RefreshCw size={14} />}
        </button>
      )}
      {list.data && !list.data.ok && <span className="check ng" title={list.data.message}><CircleAlert size={13} /> 一覧を取れなかった</span>}
    </>
  );
}

export function SettingsPage() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const [rows, setRows] = useState<Row[]>([]);
  const [defaultId, setDefaultId] = useState('');
  const [checks, setChecks] = useState<Record<string, Check>>({});

  const apply = (s: Settings) => {
    setRows(s.models.map(toRow));
    setDefaultId(s.defaultModelId);
  };
  useEffect(() => {
    if (settings.data) apply(settings.data);
  }, [settings.data]);

  const save = useMutation({
    mutationFn: () => api.saveSettings({ models: rows.map(toModel), defaultModelId: defaultId }),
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
  // モデルの種類は、プラグインが出すもの（入れているか・一覧を出せるかも添える）
  const plugins = useQuery({ queryKey: ['plugins'], queryFn: api.plugins });
  const kinds = (plugins.data ?? []).flatMap((p) =>
    p.kinds.map((k) => ({ ...k, plugin: p.id, enabled: p.enabled, canList: p.enabled && p.listModels, label: k.label === p.label ? k.label : `${k.label}（${p.label}）` })),
  );
  const kindOf = (key: string) => kinds.find((k) => k.key === key);

  if (!settings.data) return <div className="page">{settings.error ? <div className="error-box">{settings.error.message}</div> : <div className="loading-inline">読み込み中…</div>}</div>;

  return (
    <div className="page settings">
      <h2>セッションのモデル</h2>
      <div className="card models">
        {rows.map((r) => {
          const k = kindOf(r.kind);
          return (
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
                <select value={r.kind} onChange={(e) => update(r.key, { kind: e.target.value, model: '' })}>
                  {/* 種類はプラグインが出す。入れていないプラグインの種類も、選べるが動かない */}
                  {kinds.map((x) => (
                    <option key={x.key} value={x.key}>
                      {x.label}
                      {x.enabled ? '' : '（プラグインを入れていない）'}
                    </option>
                  ))}
                  {!k && <option value={r.kind}>{r.kind}（プラグインが無い）</option>}
                </select>
                <ModelName kind={r.kind} canList={!!k?.canList} value={r.model} placeholder={k?.placeholder ?? 'モデル'} onChange={(v) => update(r.key, { model: v })} />
                <button type="button" disabled={k?.nameOptional === false && !r.model.trim()} onClick={() => check(`m${r.key}`, () => api.checkModel(toModel(r)))}>
                  確かめる
                </button>
              </div>
              <Result r={checks[`m${r.key}`]} />
            </div>
          );
        })}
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
        <p className="muted small">
          モデルの種類はプラグインが出す。種類を増やすには、プラグインの画面でプラグインを入れる。メインは Claude のモデルだけで動く（メインの画面で選ぶ）。
        </p>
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
