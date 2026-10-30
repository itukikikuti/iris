import { useEffect, useId, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, Loader2 } from 'lucide-react';
import { EFFORT_LABEL, EFFORT_LEVELS, type AppState, type EffortLevel } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { ModelSelect, type ModelEntry } from '../components/ModelSelect.tsx';
import { ErrorCallout, SavedNote, useFlash } from './settings/common.tsx';

interface Draft {
  head: string;
  model?: ModelEntry;
  effort?: EffortLevel;
}

/** メインが start_session で作るセッションのデフォルト（プロバイダー・モデル・エフォート） */
export function WorkDefaultSection({ state }: { state: AppState }) {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const plugins = useQuery({ queryKey: ['plugins'], queryFn: api.plugins });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, flash] = useFlash();
  const ids = { head: useId(), model: useId(), effort: useId() };

  const wd = settings.data?.workDefault ?? {};
  const current = state.models.find((m) => m.id === wd.modelId);
  const heads = (plugins.data ?? []).filter((p) => p.enabled && p.kinds.length);
  const initial: Draft = { head: current?.head ?? '', model: current, effort: wd.effort };
  const [draft, setDraft] = useState<Draft | null>(null);
  const d = draft ?? initial;
  const head = heads.find((p) => p.id === d.head);
  const kind = head?.kinds.find((k) => k.key === d.model?.kind);
  const effortOk = !!kind?.effort;
  const fallback = state.models.find((m) => m.id === state.defaultModelId);

  // 保存済みの値が変わったら（ほかの画面で変えたときなど）、編集していなければ合わせる
  useEffect(() => {
    if (!busy) setDraft(null);
  }, [wd.modelId, wd.effort]); // eslint-disable-line react-hooks/exhaustive-deps

  const dirty =
    !!draft &&
    (draft.head !== initial.head ||
      `${draft.model?.kind}|${draft.model?.name}` !== `${initial.model?.kind}|${initial.model?.name}` ||
      (draft.effort ?? '') !== (initial.effort ?? ''));
  const missingModel = !!d.head && !d.model;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (missingModel) {
      setError('モデルを選択してください');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const effort = effortOk ? d.effort : undefined;
      await api.saveWorkDefault(d.head && d.model ? { kind: d.model.kind, name: d.model.name, label: d.model.label, effort } : {});
      await qc.invalidateQueries({ queryKey: ['settings'] });
      await qc.invalidateQueries({ queryKey: ['state'] });
      setDraft(null);
      flash();
    } catch (err) {
      setError(`保存できませんでした: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const loading = settings.isPending || plugins.isPending;
  const loadError = (settings.error ?? plugins.error) as Error | null;

  return (
    <section className="section" aria-labelledby="settings-defaults">
      <div className="section-head">
        <div>
          <h2 id="settings-defaults" className="section-title">
            新規セッションのデフォルト
          </h2>
          <p className="section-desc">メインがモデルを指定せずにセッションを作成したときに使います。</p>
        </div>
      </div>
      {loadError ? (
        <ErrorCallout>設定を読み込めませんでした: {loadError.message}</ErrorCallout>
      ) : (
        <form className="card card-flush" onSubmit={(e) => void save(e)} aria-busy={loading}>
          <div className="form-rows">
            <div className="form-row">
              <div className="form-row-label">
                <label htmlFor={ids.head}>プロバイダー</label>
                <p className="hint">{fallback ? `指定しない場合は ${fallback.label} を使います。` : '指定しない場合はデフォルトのモデルを使います。'}</p>
              </div>
              <div className="form-row-control">
                {loading ? (
                  <span className="skeleton" style={{ height: 36 }} />
                ) : (
                  <select
                    id={ids.head}
                    className="select"
                    value={head?.id ?? ''}
                    onChange={(e) => {
                      setError('');
                      setDraft({ head: e.target.value, model: undefined, effort: d.effort });
                    }}
                  >
                    <option value="">指定しない</option>
                    {heads.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>
            <div className="form-row">
              <div className="form-row-label">
                <span id={ids.model}>モデル</span>
              </div>
              <div className="form-row-control">
                {loading ? (
                  <span className="skeleton" style={{ height: 36 }} />
                ) : (
                  <ModelSelect
                    className="select"
                    aria-label="モデル"
                    kinds={head?.kinds.map((k) => k.key) ?? []}
                    configured={settings.data?.models ?? []}
                    current={d.model}
                    enabled={!!head?.listModels}
                    disabled={!head}
                    placeholder={head ? '選択してください' : 'プロバイダーを選択してください'}
                    onPick={(m) => {
                      setError('');
                      setDraft({ ...d, model: m });
                    }}
                  />
                )}
              </div>
            </div>
            <div className="form-row">
              <div className="form-row-label">
                <label htmlFor={ids.effort}>エフォート</label>
                <p className="hint">{d.model && !effortOk ? 'このモデルでは指定できません。' : 'デフォルトは Claude Code が決定します。'}</p>
              </div>
              <div className="form-row-control">
                {loading ? (
                  <span className="skeleton" style={{ height: 36 }} />
                ) : (
                  <select
                    id={ids.effort}
                    className="select"
                    value={effortOk ? (d.effort ?? '') : ''}
                    disabled={!effortOk}
                    onChange={(e) => setDraft({ ...d, effort: (e.target.value || undefined) as EffortLevel | undefined })}
                  >
                    <option value="">デフォルト</option>
                    {EFFORT_LEVELS.map((l) => (
                      <option key={l} value={l}>
                        {EFFORT_LABEL[l]}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>
          </div>
          {error && (
            <div className="card-section">
              <p className="form-error">
                <CircleAlert size={14} />
                {error}
              </p>
            </div>
          )}
          <div className="card-footer">
            <SavedNote show={saved} />
            {dirty && (
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => {
                  setDraft(null);
                  setError('');
                }}>
                元に戻す
              </button>
            )}
            <button type="submit" className="btn btn-primary" disabled={busy || !dirty}>
              {busy && <Loader2 className="spin" size={16} />}
              {busy ? '保存中…' : '保存'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
