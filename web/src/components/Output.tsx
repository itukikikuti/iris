import { useState } from 'react';
import { Code } from './Markdown.tsx';
import { withToken } from '../files.ts';

/** 長い出力は途中まで見せて、残りはボタンで開く */
export function Output({ text, lang, maxLines = 24 }: { text: string; lang?: string; maxLines?: number }) {
  const [all, setAll] = useState(false);
  const lines = text.split('\n');
  const long = lines.length > maxLines;
  const shown = all || !long ? text : lines.slice(0, maxLines).join('\n');
  return (
    <div className="output">
      {lang ? <Code code={shown} lang={lang} /> : <pre className="plain">{shown}</pre>}
      {long && (
        <button type="button" className="link-btn" onClick={() => setAll(!all)}>
          {all ? '折りたたむ' : `すべて表示（${lines.length} 行）`}
        </button>
      )}
    </div>
  );
}

export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((c) => c?.type === 'text')
      .map((c) => c.text)
      .join('\n');
  }
  return content == null ? '' : JSON.stringify(content, null, 2);
}

/**
 * 道具の結果の中身のかたまりが画像なら、その src。
 * 動いている間に届くものは base64、記録から読んだものはサーバーが画像の URL（source.type: 'url'。/api/ の下）に置き換えている
 */
function contentImageSrc(c: any): string | undefined {
  if (c?.type !== 'image') return undefined;
  const src = c.source;
  if (src?.type === 'base64' && typeof src.data === 'string') return `data:${src.media_type};base64,${src.data}`;
  if (src?.type === 'url' && typeof src.url === 'string' && src.url.startsWith('/api/')) return withToken(src.url);
  return undefined;
}

/** 道具の結果に入っている画像の src */
export function contentImages(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.map(contentImageSrc).filter((s): s is string => !!s);
}

export function ContentImages({ content }: { content: unknown }) {
  const images = contentImages(content);
  if (!images.length) return null;
  return (
    <div className="images">
      {images.map((src, i) => (
        <img key={i} src={src} alt="" loading="lazy" />
      ))}
    </div>
  );
}
