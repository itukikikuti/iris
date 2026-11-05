import { EFFORT_LABEL, EFFORT_LEVELS, type EffortLevel } from '../../../shared/types.ts';

/** 考える量（エフォート）の選択。空は Claude Code の既定に任せる */
export function EffortPicker({
  value,
  onChange,
  disabled,
  className = 'tool-select',
  id,
}: {
  value?: EffortLevel;
  onChange: (v: EffortLevel | null) => void;
  disabled?: boolean;
  /** 入力欄のツールバー以外（フォーム）に置くときは select など */
  className?: string;
  id?: string;
}) {
  return (
    <select
      id={id}
      className={className}
      value={value ?? ''}
      disabled={disabled}
      onChange={(e) => onChange((e.target.value || null) as EffortLevel | null)}
      aria-label="エフォート"
      title="エフォート（Claude のみ有効）"
    >
      <option value="">デフォルト</option>
      {EFFORT_LEVELS.map((l) => (
        <option key={l} value={l}>
          {EFFORT_LABEL[l]}
        </option>
      ))}
    </select>
  );
}
