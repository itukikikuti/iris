import { useMemo, type MouseEvent } from 'react';
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';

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

/** コードブロックの「コピー」ボタン（HTML の中にあるので、まとめて受ける） */
function onCodeCopy(e: MouseEvent<HTMLDivElement>) {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.code-copy');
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

export function Markdown({ text, className }: { text: string; className?: string }) {
  const html = useMemo(() => DOMPurify.sanitize(md.parse(text ?? '', { async: false }) as string), [text]);
  return <div className={`md ${className ?? ''}`} onClick={onCodeCopy} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function Code({ code, lang }: { code: string; lang?: string }) {
  const html = useMemo(() => highlight(code, lang), [code, lang]);
  return (
    <pre className="code">
      <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
}
