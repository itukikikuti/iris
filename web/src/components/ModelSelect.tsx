import { useQueries } from '@tanstack/react-query';
import { api } from '../api.ts';

export interface ModelEntry {
  kind: string;
  name: string;
  label: string;
}

/** 選択肢の値（種類とモデル名を1つの文字列にする） */
const keyOf = (m: { kind: string; name: string }) => `${m.kind}|${m.name}`;

/**
 * モデルのプルダウン。入力欄下（セッションのモデル）も作業セッションの既定も、これを使う。
 * 頭（プラグイン）の種類すべてのモデルを1つにまとめて出す（例: Claude の頭は Claude のモデルと Ollama のモデル）。
 * プラグインが出す実際の一覧が取れればそれを、取れなければ設定済みのものを出し、設定で足したものも必ず含める
 */
export function ModelSelect({
  kinds,
  configured,
  current,
  enabled = true,
  disabled,
  placeholder,
  onPick,
  ...attrs
}: {
  kinds: string[];
  configured: ModelEntry[];
  /** 今選んでいるモデル */
  current?: ModelEntry;
  enabled?: boolean;
  disabled?: boolean;
  /** 何も選んでいないときの表示 */
  placeholder?: string;
  onPick: (m: ModelEntry) => void;
  className?: string;
  id?: string;
  'aria-label': string;
  title?: string;
}) {
  const lists = useQueries({
    queries: kinds.map((kind) => ({
      queryKey: ['models', kind],
      queryFn: () => api.listModels(kind),
      enabled,
      staleTime: 10 * 60 * 1000,
      retry: false,
    })),
  });
  const options = kinds.flatMap((kind, i) => {
    const data = lists[i].data;
    const out: ModelEntry[] = data?.ok ? data.models.map((m) => ({ kind, name: m.name, label: m.label })) : [];
    for (const m of configured) if (m.kind === kind && !out.some((o) => o.name === m.name)) out.push(m);
    return out;
  });
  const cur = current && kinds.includes(current.kind) ? current : undefined;
  if (cur && !options.some((o) => keyOf(o) === keyOf(cur))) options.unshift(cur);
  return (
    <select
      {...attrs}
      disabled={disabled}
      value={cur ? keyOf(cur) : ''}
      onChange={(e) => {
        const picked = options.find((o) => keyOf(o) === e.target.value);
        if (picked) onPick(picked);
      }}
    >
      {!cur && <option value="">{placeholder ?? '選択してください'}</option>}
      {options.map((m) => (
        <option key={keyOf(m)} value={keyOf(m)}>
          {m.label || 'デフォルト'}
        </option>
      ))}
    </select>
  );
}
