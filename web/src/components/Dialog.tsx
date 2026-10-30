// 確認ダイアログ。window.confirm の代わりに、どこからでも `await confirmDialog({...})` で呼べる。
// 画面に出すのは App に置いた <DialogHost /> の役目。

import { useEffect, useId, useRef, useSyncExternalStore, type ReactNode } from 'react';

export interface ConfirmOptions {
  /** 例: 「デバイス「pc」を削除しますか？」 */
  title: string;
  /** 1 文の補足。例: 「この操作は取り消せません。」 */
  body?: ReactNode;
  /** 実行ボタン。例: 「削除」。省略時は「OK」 */
  confirmLabel?: string;
  /** 省略時は「キャンセル」 */
  cancelLabel?: string;
  /** 削除など取り消せない操作なら true（実行ボタンが赤くなる） */
  danger?: boolean;
  /** お知らせだけ（ボタンは 1 つ）。alertDialog が使う */
  notice?: boolean;
}

interface Pending extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

let current: Pending | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  current?.resolve(false);
  return new Promise((resolve) => {
    current = { ...options, resolve };
    emit();
  });
}

/** window.alert の代わり（失敗のお知らせなど）。閉じるボタンだけ */
export function alertDialog(options: { title: string; body?: ReactNode; closeLabel?: string }): Promise<void> {
  return confirmDialog({ title: options.title, body: options.body, confirmLabel: options.closeLabel ?? '閉じる', notice: true }).then(() => undefined);
}

function settle(ok: boolean) {
  const p = current;
  current = null;
  emit();
  p?.resolve(ok);
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export function DialogHost() {
  const dialog = useSyncExternalStore(subscribe, () => current);
  if (!dialog) return null;
  return <ConfirmModal key={dialog.title} dialog={dialog} />;
}

function ConfirmModal({ dialog }: { dialog: Pending }) {
  const titleId = useId();
  const bodyId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    // 取り消せない操作は、うっかり Enter で実行しないようキャンセルにフォーカスする
    (dialog.danger ? cancelRef : confirmRef).current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        settle(false);
      } else if (e.key === 'Tab') {
        const items = [dialog.notice ? null : cancelRef.current, confirmRef.current].filter(Boolean) as HTMLElement[];
        const i = items.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length]?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      before?.focus?.();
    };
  }, [dialog]);

  return (
    <div
      className="modal-backdrop"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) settle(false);
      }}
    >
      <div className="modal" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={dialog.body ? bodyId : undefined}>
        <h2 id={titleId} className="modal-title">
          {dialog.title}
        </h2>
        {dialog.body && (
          <div id={bodyId} className="modal-text">
            {dialog.body}
          </div>
        )}
        <div className="modal-actions">
          {!dialog.notice && (
            <button ref={cancelRef} type="button" className="btn btn-secondary" onClick={() => settle(false)}>
              {dialog.cancelLabel ?? 'キャンセル'}
            </button>
          )}
          <button
            ref={confirmRef}
            type="button"
            className={dialog.danger ? 'btn btn-danger-solid' : dialog.notice ? 'btn btn-secondary' : 'btn btn-primary'}
            onClick={() => settle(true)}
          >
            {dialog.confirmLabel ?? 'OK'}
          </button>
        </div>
      </div>
    </div>
  );
}
