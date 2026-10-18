import { useQueries } from '@tanstack/react-query';
import { api } from './api.ts';

export interface ModelEntry {
  kind: string;
  name: string;
  label: string;
}

/** 選択肢の値（種類とモデル名を1つの文字列にする） */
export const modelKey = (m: { kind: string; name: string }) => `${m.kind}|${m.name}`;
export const parseModelKey = (key: string) => {
  const i = key.indexOf('|');
  return { kind: key.slice(0, i), name: key.slice(i + 1) };
};

/**
 * 種類ごとに、選べるモデルを集める。プラグインが出す実際の一覧が取れればそれを、
 * 取れなければ設定済みのものを出し、設定で足したものも必ず含める
 */
export function useModelChoices(kinds: string[], configured: ModelEntry[], enabled = true): ModelEntry[] {
  const lists = useQueries({
    queries: kinds.map((kind) => ({
      queryKey: ['models', kind],
      queryFn: () => api.listModels(kind),
      enabled,
      staleTime: 10 * 60 * 1000,
      retry: false,
    })),
  });
  return kinds.flatMap((kind, i) => {
    const data = lists[i].data;
    const out: ModelEntry[] = data?.ok ? data.models.map((m) => ({ kind, name: m.name, label: m.label })) : [];
    for (const m of configured) if (m.kind === kind && !out.some((o) => o.name === m.name)) out.push(m);
    return out;
  });
}
