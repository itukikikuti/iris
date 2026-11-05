// 設定画面だけで使う小さな部品（コピー・保存済み表示・折りたたみ。「…」メニューは components/Menu.tsx）

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronRight, CircleAlert, Copy } from 'lucide-react';
import { cx } from '../../util.ts';

/** しばらくだけ true になる（「保存しました」「コピーしました」の表示） */
export function useFlash(ms = 2400): [boolean, () => void] {
  const [on, setOn] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const flash = useCallback(() => {
    clearTimeout(timer.current);
    setOn(true);
    timer.current = setTimeout(() => setOn(false), ms);
  }, [ms]);
  return [on, flash];
}

export function SavedNote({ show, children = '保存しました' }: { show: boolean; children?: ReactNode }) {
  return (
    <span className={cx('saved-note', show && 'show')} role="status" aria-live="polite">
      {show && (
        <>
          <Check size={14} />
          {children}
        </>
      )}
    </span>
  );
}

/** クリップボードにコピーするボタン。label を渡すと文字付き、無ければアイコンだけ */
export function CopyButton({ text, label, className }: { text: string; label?: string; className?: string }) {
  const [done, flash] = useFlash(1800);
  const copy = async () => {
    try {
      await navigator.clipboard?.writeText(text);
      flash();
    } catch {
      // コピーできない環境（http など）では何もしない
    }
  };
  const name = done ? 'コピーしました' : 'コピー';
  return label ? (
    <button type="button" className={cx('btn btn-secondary btn-sm', className)} onClick={() => void copy()}>
      {done ? <Check size={14} /> : <Copy size={14} />}
      {done ? 'コピーしました' : label}
    </button>
  ) : (
    <button type="button" className={cx('btn btn-ghost btn-icon btn-sm', className)} aria-label={name} title={name} onClick={() => void copy()}>
      {done ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

/** コピーボタン付きのコードブロック（公開鍵・コマンド） */
export function CodeBlock({ code, wrap }: { code: string; wrap?: boolean }) {
  return (
    <div className={cx('code-block', wrap && 'wrap')}>
      <pre>{code}</pre>
      <CopyButton text={code} className="code-block-copy" />
    </div>
  );
}

export function ErrorCallout({ children }: { children: ReactNode }) {
  return (
    <div className="callout callout-err" role="alert">
      <CircleAlert size={16} />
      <div className="callout-body">{children}</div>
    </div>
  );
}

/** 折りたたみ（「詳細設定」「セットアップ手順」など） */
export function Disclosure({ summary, children, defaultOpen, className }: { summary: ReactNode; children: ReactNode; defaultOpen?: boolean; className?: string }) {
  return (
    <details className={cx('disclosure', className)} open={defaultOpen}>
      <summary>
        <ChevronRight size={14} className="disclosure-chevron" />
        {summary}
      </summary>
      <div className="disclosure-body">{children}</div>
    </details>
  );
}


export { MoreMenu, type MenuItem } from '../../components/Menu.tsx';
