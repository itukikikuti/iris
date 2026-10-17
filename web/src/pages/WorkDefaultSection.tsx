import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AppState, EffortLevel } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { EffortPicker } from '../components/EffortPicker.tsx';

/** メインが start_session で作る作業セッションの既定（頭・モデル・エフォート） */
export function WorkDefaultSection({ state }: { state: AppState }) {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const plugins = useQuery({ queryKey: ['plugins'], queryFn: api.plugins });
  const [error, setError] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const wd = settings.data?.workDefault ?? {};
  const current = state.models.find((m) => m.id === wd.modelId);
  const heads = (plugins.data ?? []).filter((p) => p.enabled && p.kinds.length);
  const head = heads.find((p) => p.id === (picked ?? current?.head));
  const kind = current && head?.kinds.some((k) => k.key === current.kind) ? current.kind : head?.kinds[0]?.key;
  const kindInfo = head?.kinds.find((k) => k.key === kind);

  // そのプラグインで選べるモデル。一覧を出せないプラグインは、設定にあるモデルだけ
  const list = useQuery({
    queryKey: ['work-default-models', kind],
    queryFn: () => api.listModels(kind!),
    enabled: !!head && !!kind && head.listModels,
    staleTime: 60_000,
  });
  const configured = (settings.data?.models ?? []).filter((m) => m.kind === kind).map((m) => ({ name: m.name, label: m.label }));
  const choices = list.data?.ok && list.data.models.length ? list.data.models : configured;
  const curName = current && current.kind === kind ? current.name : undefined;
  const options = curName !== undefined && !choices.some((c) => c.name === curName) ? [...choices, { name: curName, label: current!.label }] : choices;

  const save = async (next: { kind?: string; name?: string; label?: string; effort?: EffortLevel; modelId?: string }) => {
    setError('');
    try {
      await api.saveWorkDefault(next);
      await qc.invalidateQueries({ queryKey: ['settings'] });
      await qc.invalidateQueries({ queryKey: ['state'] });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="work-default">
      <h2>作業セッションの既定</h2>
      <p className="muted small">メインが start_session でモデルを指さなかったときに使う。未設定なら、今まで通り。</p>
      <div className="add-row">
        <select
          aria-label="プラグイン"
          value={head?.id ?? ''}
          onChange={(e) => {
            setPicked(e.target.value || null);
            void save({});
          }}
        >
          <option value="">未設定</option>
          {heads.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
        <select
          aria-label="モデル"
          disabled={!head}
          value={curName ?? ''}
          onChange={(e) => {
            const c = options.find((o) => o.name === e.target.value);
            if (c && kind) void save({ kind, name: c.name, label: c.label, effort: wd.effort });
          }}
        >
          {curName === undefined && <option value="">{list.isLoading ? '読み込み中…' : '選ぶ'}</option>}
          {options.map((o) => (
            <option key={o.name} value={o.name}>
              {o.label || '（頭の既定）'}
            </option>
          ))}
        </select>
        {kindInfo?.effort && curName !== undefined && <EffortPicker value={wd.effort} onChange={(v) => void save({ modelId: wd.modelId, effort: v ?? undefined })} />}
      </div>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}
