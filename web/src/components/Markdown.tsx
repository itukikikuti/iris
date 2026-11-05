import { useEffect, useMemo, useRef, type MouseEvent } from 'react';
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import { openLightbox, scopedImageSrc, useImageScope } from './Images.tsx';
import { fileImageSrc, fileLinkHref, sessionBase } from '../files.ts';

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function highlight(code: string, lang?: string): string {
  if (code.length > 200_000) return escapeHtml(code);
  if (lang && hljs.getLanguage(lang)) {
    try {
      return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    } catch {
      // 失敗したらそのまま
    }
  }
  return escapeHtml(code);
}

const md = new Marked({ gfm: true, breaks: true });
md.use({
  renderer: {
    code({ text, lang }) {
      const language = (lang ?? '').split(/\s/)[0];
      return (
        `<div class="code-block"><div class="code-head"><span class="code-lang">${escapeHtml(language || 'text')}</span>` +
        `<button type="button" class="code-copy" aria-label="コードをコピー">コピー</button></div>` +
        `<pre class="code"><code class="hljs">${highlight(text, language)}</code></pre></div>`
      );
    },
  },
});

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

/** クリップボードへ写す（http で開いているときは古い方法で） */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 下の方法で試す
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

/**
 * Markdown を安全な HTML にする。
 * 画像は、そのセッションの画像の URL に直す（fileDir があれば、ファイル画面の .md として、そのフォルダから数える）。
 * iris のデータの中のファイルへのリンクは、ファイル画面へのリンクに直す（範囲の外・URL はそのまま）
 */
function render(text: string, scope: string | undefined, fileDir: string | undefined): string {
  const html = DOMPurify.sanitize(md.parse(text ?? '', { async: false }) as string);
  if (!html.includes('<img') && !html.includes('<a')) return html;
  // 読み込みの始まらない別の文書の上で直す
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const base = fileDir ?? sessionBase(scope);
  doc.querySelectorAll('a[href]').forEach((a) => {
    const to = fileLinkHref(a.getAttribute('href') ?? '', base);
    if (!to) return;
    a.setAttribute('href', to);
    a.removeAttribute('target');
    a.removeAttribute('rel');
    a.classList.add('file-link');
  });
  doc.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src') ?? '';
    img.setAttribute('src', fileDir ? fileImageSrc(src, fileDir) : scopedImageSrc(src, scope));
    img.setAttribute('loading', 'lazy');
    img.setAttribute('decoding', 'async');
    // 読めなかったときに出すため、元の書き方を残す
    img.dataset.src = src;
  });
  return doc.body.innerHTML;
}

/** 読めなかった画像は、壊れた絵の代わりに一言とパスを出す */
function onImageError(e: Event) {
  const img = e.target as HTMLElement;
  if (img.tagName !== 'IMG' || img.dataset.failed) return;
  img.dataset.failed = '1';
  const note = document.createElement('span');
  note.className = 'md-img-error';
  note.textContent = `画像を表示できません: ${img.dataset.src || img.getAttribute('alt') || ''}`;
  img.replaceWith(note);
}

/** コードブロックの「コピー」ボタンと、画像の拡大（HTML の中にあるので、まとめて受ける） */
function onMdClick(e: MouseEvent<HTMLDivElement>) {
  const target = e.target as HTMLElement;
  if (target.tagName === 'IMG' && !target.closest('a')) {
    const img = target as HTMLImageElement;
    openLightbox(img.currentSrc || img.src, img.alt);
    return;
  }
  const btn = target.closest<HTMLButtonElement>('.code-copy');
  if (!btn) return;
  const code = btn.closest('.code-block')?.querySelector('code')?.textContent ?? '';
  void copyText(code).then((ok) => {
    btn.textContent = ok ? 'コピーしました' : 'コピーできませんでした';
    btn.dataset.state = ok ? 'ok' : 'err';
    window.setTimeout(() => {
      btn.textContent = 'コピー';
      delete btn.dataset.state;
    }, 1600);
  });
}

/** scope はそのメッセージのセッション。省略すると、まわりの ImageScope のセッション。fileDir はファイル画面の .md のフォルダ（絶対パス） */
export function Markdown({ text, className, scope, fileDir }: { text: string; className?: string; scope?: string; fileDir?: string }) {
  const ctx = useImageScope();
  const sid = scope ?? ctx;
  const html = useMemo(() => render(text, sid, fileDir), [text, sid, fileDir]);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // error は泡立たないので、捕まえる側で受ける
    el.addEventListener('error', onImageError, true);
    return () => el.removeEventListener('error', onImageError, true);
  }, []);
  return <div ref={ref} className={`md ${className ?? ''}`} onClick={onMdClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function Code({ code, lang }: { code: string; lang?: string }) {
  const html = useMemo(() => highlight(code, lang), [code, lang]);
  return (
    <pre className="code">
      <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
}
