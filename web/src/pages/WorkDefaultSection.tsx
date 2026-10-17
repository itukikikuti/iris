import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AppState, EffortLevel } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { EffortPicker } from '../components/EffortPicker.tsx';

/** メインが start_session で作る作業セッションの既定（頭・モデル・エフォート） */
export function WorkDefaultSection({ state }: { state: AppState }) {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const [error, setError] = useState('');
  const wd = settings.data?.workDefault ?? {};
  const model = state.models.find((m) => m.id === wd.modelId);
  const [head, setHead] = useState<string | null>(null);
  const curHead = head ?? model?.head ?? '';
  const heads = [...new Set(state.models.map((m) => m.head).filter(Boolean))];
  const candidates = state.models.filter((m) => m.head === curHead);

  const save = async (next: { modelId?: string; effort?: EffortLevel }) => {
    setError('');
    try {
      await api.saveWorkDefault(next);
      await qc.invalidateQueries({ queryKey: ['settings'] });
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
          value={curHead}
          onChange={(e) => {
            setHead(e.target.value);
            void save({});
          }}
        >
          <option value="">未設定</option>
          {heads.map((h) => (
            <option key={h} value={h}>
              {h}
            </option>
          ))}
        </select>
        <select aria-label="モデル" value={wd.modelId ?? ''} disabled={!curHead} onChange={(e) => void save({ modelId: e.target.value || undefined })}>
          <option value="">選ぶ</option>
          {candidates.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name ? `${m.label}（${m.name}）` : m.label}
            </option>
          ))}
        </select>
        {model?.effort && <EffortPicker value={wd.effort} onChange={(v) => void save({ modelId: wd.modelId, effort: v ?? undefined })} />}
      </div>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}
