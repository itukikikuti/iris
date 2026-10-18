import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AppState, EffortLevel } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { EffortPicker } from '../components/EffortPicker.tsx';
import { ModelSelect } from '../components/ModelSelect.tsx';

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
        <ModelSelect
          aria-label="モデル"
          kinds={head?.kinds.map((k) => k.key) ?? []}
          configured={settings.data?.models ?? []}
          current={current}
          enabled={!!head?.listModels}
          disabled={!head}
          onPick={(m) => void save({ ...m, effort: wd.effort })}
        />
        {head?.kinds.find((k) => k.key === current?.kind)?.effort && <EffortPicker value={wd.effort} onChange={(v) => void save({ modelId: wd.modelId, effort: v ?? undefined })} />}
      </div>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}
