// エージェントの追加と、役割の編集のダイアログ。
// agent を渡すと役割の編集（名前・モデルは変えない。モデルとエフォートは会話の入力欄で変える）。

import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { CircleAlert, Loader2 } from 'lucide-react';
import type { AppState, EffortLevel, SessionMeta } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { EffortPicker } from './EffortPicker.tsx';
import { ModelSelect, type ModelEntry } from './ModelSelect.tsx';

export function AgentDialog({
  state,
  agent,
  onClose,
  onSaved,
}: {
  state: AppState;
  agent?: SessionMeta;
  onClose: () => void;
  onSaved?: (s: SessionMeta) => void;
}) {
  const titleId = useId();
  const nameId = useId();
  const descId = useId();
  const modelId = useId();
  const effortId = useId();
  const claudeModels = state.models.filter((m) => m.head === 'claude');
  // 最初はメインと同じモデル（メインがまだ無ければ最初の Claude のモデル）
  const initialModel = claudeModels.find((m) => m.id === state.main?.modelId) ?? claudeModels[0];
  const [name, setName] = useState('');
  const [description, setDescription] = useState(agent?.description ?? '');
  const [model, setModel] = useState<ModelEntry | undefined>(initialModel);
  const [effort, setEffort] = useState<EffortLevel | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const showEffort = !!model && (state.models.find((m) => m.kind === model.kind)?.effort ?? false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const submit = async () => {
    if (busy) return;
    if (!agent && !name.trim()) {
      setErr('名前を入力してください');
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const saved = agent
        ? await api.updateTeam(agent.id, { description: description.trim() })
        : await api.createTeam({
            name: name.trim(),
            description: description.trim(),
            model: model && { kind: model.kind, name: model.name, label: model.label },
            effort: showEffort ? effort : undefined,
          });
      onSaved?.(saved);
      onClose();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };

  // 会話の画面の中に置くと .page h2 などの書式が効いてしまうので、body に出す（確認ダイアログと同じ見た目に）
  return createPortal(
    <div
      className="modal-backdrop"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <form
        className="modal agent-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <h2 id={titleId} className="modal-title">
          {agent ? `「${agent.title}」の役割を編集` : 'エージェントを追加'}
        </h2>
        <div className="agent-dialog-fields">
          {!agent && (
            <label className="field" htmlFor={nameId}>
              名前
              <input
                id={nameId}
                className="input"
                value={name}
                maxLength={40}
                placeholder="例: 漫画"
                autoFocus
                aria-invalid={err && !name.trim() ? true : undefined}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          )}
          <label className="field" htmlFor={descId}>
            役割
            <textarea
              id={descId}
              className="textarea"
              rows={2}
              value={description}
              maxLength={500}
              placeholder="例: 漫画の企画とネームの管理"
              autoFocus={!!agent}
              onChange={(e) => setDescription(e.target.value)}
            />
            <span className="hint">ほかのセッションにも表示されます。</span>
          </label>
          {!agent && (
            <div className="agent-dialog-row">
              <div className="field">
                <label className="field-label" htmlFor={modelId}>
                  モデル
                </label>
                <ModelSelect
                  id={modelId}
                  className="select"
                  kinds={[...new Set(claudeModels.map((m) => m.kind))]}
                  configured={claudeModels}
                  current={model}
                  onPick={setModel}
                  aria-label="モデル"
                />
              </div>
              {showEffort && (
                <div className="field">
                  <label className="field-label" htmlFor={effortId}>
                    エフォート
                  </label>
                  <EffortPicker id={effortId} className="select" value={effort} onChange={(v) => setEffort(v ?? undefined)} />
                </div>
              )}
            </div>
          )}
        </div>
        {err && (
          <p className="form-error" role="alert">
            <CircleAlert size={14} aria-hidden="true" />
            {err}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>
            キャンセル
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy && <Loader2 className="spin" size={16} />}
            {agent ? (busy ? '保存中…' : '保存') : busy ? '追加中…' : '追加'}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
