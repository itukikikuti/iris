// 画像の表示：セッションの画像の URL・拡大表示（ライトボックス）。
// Markdown の `![説明](パス)` のパスは、そのメッセージのセッションの画像の URL（/api/sessions/<id>/image?path=…）に直して読む。
// http(s)・data:・blob:・/api/ で始まるものはそのまま使う。

import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ExternalLink, X } from 'lucide-react';
import { withToken } from '../files.ts';

/** いま表示しているメッセージのセッション（画像の相対パス・絶対パスを、このセッションの画像として読む） */
export const ImageScope = createContext<string | undefined>(undefined);

export const useImageScope = (): string | undefined => useContext(ImageScope);

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;

/** 画像のファイル名か */
export const isImagePath = (p: string): boolean => IMAGE_EXT.test(p);

/** セッションの画像の URL */
export const sessionImageUrl = (sessionId: string, path: string): string =>
  withToken(`/api/sessions/${encodeURIComponent(sessionId)}/image?path=${encodeURIComponent(path)}`);

/** そのまま読める URL か（外の画像・埋め込み・iris の API） */
const isDirectSrc = (src: string): boolean => /^(?:https?:|data:|blob:|\/\/|\/api\/)/i.test(src);

/** Markdown の画像の src を、セッションの画像の URL に直す。直せない・直す必要が無ければそのまま */
export function scopedImageSrc(src: string, scope: string | undefined): string {
  if (!scope || !src || isDirectSrc(src)) return src;
  let p = src;
  try {
    // marked は URL として書き直す（日本語や空白は %xx になる）ので、元のパスに戻す
    p = decodeURI(src);
  } catch {
    // そのまま
  }
  return sessionImageUrl(scope, p);
}

const MD_IMAGE = /!\[([^\]]*)\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"\n]*")?\s*\)/g;

/** 文の中の Markdown の画像（`![説明](パス)`）を拾う。Markdown で表示しない文（セッションの結果など）に画像を添えるため */
export function markdownImages(text: string): { alt: string; src: string }[] {
  const out: { alt: string; src: string }[] = [];
  for (const m of text.matchAll(MD_IMAGE)) out.push({ alt: m[1], src: (m[2] ?? m[3]).trim() });
  return out;
}

/** 文から Markdown の画像の書き方を取り除く（画像は別に並べるとき） */
export const withoutMarkdownImages = (text: string): string => text.replace(MD_IMAGE, '').replace(/\n{3,}/g, '\n\n').trim();

// ---- 拡大表示 ----

interface Shown {
  src: string;
  alt: string;
}

let shown: Shown | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

/** 画像を画面いっぱいに拡大して見せる */
export function openLightbox(src: string, alt = ''): void {
  shown = { src, alt };
  emit();
}

function closeLightbox(): void {
  shown = null;
  emit();
}

/** App に1つ置く */
export function LightboxHost() {
  const cur = useSyncExternalStore(subscribe, () => shown);
  if (!cur) return null;
  return <Lightbox key={cur.src} src={cur.src} alt={cur.alt} />;
}

function Lightbox({ src, alt }: Shown) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeLightbox();
      }
    };
    document.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
      before?.focus?.();
    };
  }, []);

  return (
    <div
      className="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={alt ? `画像: ${alt}` : '画像'}
      onClick={(e) => {
        // 画像の外（と画像そのもの）を押したら閉じる。上の操作ボタンは閉じない
        if (!(e.target as HTMLElement).closest('.lightbox-actions')) closeLightbox();
      }}
    >
      <div className="lightbox-actions">
        <a className="lightbox-btn" href={src} target="_blank" rel="noopener noreferrer" aria-label="新しいタブで開く" title="新しいタブで開く">
          <ExternalLink size={18} aria-hidden="true" />
        </a>
        <button ref={closeRef} type="button" className="lightbox-btn" aria-label="閉じる" title="閉じる（Esc）" onClick={closeLightbox}>
          <X size={20} aria-hidden="true" />
        </button>
      </div>
      <figure className="lightbox-figure">
        <img src={src} alt={alt} />
        {alt && <figcaption>{alt}</figcaption>}
      </figure>
    </div>
  );
}

/** 押すと拡大する画像（サムネイルなど） */
export function ZoomImage({ src, alt = '', className }: { src: string; alt?: string; className?: string }) {
  const [failed, setFailed] = useState('');
  // 読めなかったら、壊れた絵の代わりに一言（src が変われば読み直す）
  if (failed === src) return <span className="md-img-error">画像を表示できません{alt ? `: ${alt}` : ''}</span>;
  return (
    <button type="button" className={`zoom-img ${className ?? ''}`} onClick={() => openLightbox(src, alt)} aria-label={alt ? `${alt} を拡大` : '画像を拡大'} title="拡大">
      <img src={src} alt={alt} loading="lazy" onError={() => setFailed(src)} />
    </button>
  );
}
