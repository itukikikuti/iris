import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AppState, EffortLevel } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { EffortPicker } from '../components/EffortPicker.tsx';
import { useModelChoices } from '../modelChoices.ts';

/** メインが start_session で作る作業セッションの既定（頭・モデル・エフォート） */
export function WorkDefaultSection({ state }: { state: AppState }) {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const plugins = useQuery({ queryKey: ['plugins'], queryFn: api.plugins });
  const [error, setError] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const wd = settings.data?.workDefault ?? {};
  const current = state.models.find((m) => m.id === wd.modelId);
  // 選ぶのは「種類」ごと（1つのプラグインが複数の種類を出すことがある。例: Claude の頭の Claude と Ollama）
  const entries = (plugins.data ?? [])
    .filter((p) => p.enabled)
    .flatMap((p) => p.kinds.map((k) => ({ ...k, plugin: p, title: p.kinds.length > 1 ? `${p.label}: ${k.label}` : p.label })));
  const kind = picked ?? current?.kind;
  const entry = entries.find((e) => e.key === kind);
  const choices = useModelChoices(
    kind ? [kind] : [],
    (settings.data?.models ?? []).map(({ kind, name, label }) => ({ kind, name, label })),
    !!entry?.plugin.listModels,
  );
  const curName = current && current.kind === kind ? current.name : undefined;
  const options = curName !== undefined && !choices.some((c) => c.name === curName) ? [...choices, { kind: kind!, name: curName, label: current!.label }] : choices;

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
          value={entry?.key ?? ''}
          onChange={(e) => {
            setPicked(e.target.value || null);
            void save({});
          }}
        >
          <option value="">未設定</option>
          {entries.map((e) => (
            <option key={e.key} value={e.key}>
              {e.title}
            </option>
          ))}
        </select>
        <select
          aria-label="モデル"
          disabled={!entry}
          value={curName ?? ''}
          onChange={(e) => {
            const c = options.find((o) => o.name === e.target.value);
            if (c && kind) void save({ kind, name: c.name, label: c.label, effort: wd.effort });
          }}
        >
          {curName === undefined && <option value="">選ぶ</option>}
          {options.map((o) => (
            <option key={o.name} value={o.name}>
              {o.label || '（頭の既定）'}
            </option>
          ))}
        </select>
        {entry?.effort && curName !== undefined && <EffortPicker value={wd.effort} onChange={(v) => void save({ modelId: wd.modelId, effort: v ?? undefined })} />}
      </div>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}
