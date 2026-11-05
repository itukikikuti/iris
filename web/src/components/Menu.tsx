// 「…」ボタンのメニュー（設定画面の行の操作・会話の見出しの切り替えなど）

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Ellipsis } from 'lucide-react';
import { cx } from '../util.ts';

/** desc は名前の下の小さい補足。current は今いる所（切り替えのメニュー） */
export type MenuItem = { label: string; icon?: ReactNode; onSelect: () => void; danger?: boolean; disabled?: boolean; desc?: string; current?: boolean } | 'separator';

/**
 * 「…」ボタンのメニュー。カードの overflow で切られないよう body に出す。
 * button を渡すと、「…」の代わりにその中身のボタンになる（見出しの切り替えなど。align=start でボタンの左端に揃える）
 */
export function MoreMenu({
  label,
  items,
  disabled,
  button,
  buttonClassName,
  align = 'end',
}: {
  label: string;
  items: MenuItem[];
  disabled?: boolean;
  button?: ReactNode;
  buttonClassName?: string;
  align?: 'start' | 'end';
}) {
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
      const left = Math.min(Math.max(margin, align === 'start' ? t.left : t.right - w), Math.max(margin, window.innerWidth - w - margin));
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
  }, [open, align]);

  useEffect(() => {
    if (!open) return;
    (menu.current?.querySelector<HTMLButtonElement>('button[aria-current="true"]') ?? menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)'))?.focus();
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
        className={cx(buttonClassName ?? 'btn btn-ghost btn-icon btn-sm', open && 'is-open')}
        aria-label={button ? undefined : label}
        title={button ? undefined : label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {button ?? <Ellipsis size={16} />}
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
                  key={`${i}-${it.label}`}
                  type="button"
                  role="menuitem"
                  className={cx('menu-item', it.danger && 'danger', it.current && 'current')}
                  aria-current={it.current ? 'true' : undefined}
                  disabled={it.disabled}
                  onClick={() => {
                    setOpen(false);
                    trigger.current?.focus();
                    it.onSelect();
                  }}
                >
                  {it.icon}
                  {it.desc ? (
                    <span className="menu-item-text">
                      <span className="truncate">{it.label}</span>
                      <span className="menu-item-desc truncate">{it.desc}</span>
                    </span>
                  ) : (
                    <span>{it.label}</span>
                  )}
                </button>
              ),
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

