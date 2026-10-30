// 設定画面だけで使う小さな部品（コピー・保存済み表示・「…」メニュー・折りたたみ）

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight, CircleAlert, Copy, Ellipsis } from 'lucide-react';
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

export type MenuItem = { label: string; icon?: ReactNode; onSelect: () => void; danger?: boolean; disabled?: boolean } | 'separator';

/** 「…」ボタンのメニュー。カードの overflow で切られないよう body に出す */
export function MoreMenu({ label, items, disabled }: { label: string; items: MenuItem[]; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const t = trigger.current?.getBoundingClientRect();
      if (!t) return;
      const m = menu.current?.getBoundingClientRect();
      const w = m?.width ?? 240;
      const h = m?.height ?? 0;
      const margin = 8;
      const left = Math.min(Math.max(margin, t.right - w), Math.max(margin, window.innerWidth - w - margin));
      let top = t.bottom + 4;
      if (top + h > window.innerHeight - margin && t.top - h - 4 >= margin) top = t.top - h - 4;
      setPos((p) => (p && p.top === top && p.left === left ? p : { top, left }));
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    const outside = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!trigger.current?.contains(t) && !menu.current?.contains(t)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const list = [...(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
        const i = list.indexOf(document.activeElement as HTMLButtonElement);
        list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
      } else if (e.key === 'Tab') {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', key);
    };
  }, [open]);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={cx('btn btn-ghost btn-icon btn-sm', open && 'is-open')}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <Ellipsis size={16} />
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            className="menu"
            role="menu"
            aria-label={label}
            style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' }}
          >
            {items.map((it, i) =>
              it === 'separator' ? (
                <div key={`sep-${i}`} className="menu-sep" role="separator" />
              ) : (
                <button
                  key={it.label}
                  type="button"
                  role="menuitem"
                  className={cx('menu-item', it.danger && 'danger')}
                  disabled={it.disabled}
                  onClick={() => {
                    setOpen(false);
                    trigger.current?.focus();
                    it.onSelect();
                  }}
                >
                  {it.icon}
                  <span>{it.label}</span>
                </button>
              ),
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
