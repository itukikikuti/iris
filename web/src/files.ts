// ファイル画面のパスと URL。
// 見られるのは iris のデータの置き場所（state.files.root）の中だけ（判定はサーバーの files.ts。ここは「ファイル画面へのリンクにするか」を決めるだけ）。
// 画面の URL は #/files/<データの置き場所からの相対パス>（区切りごとに %xx）。

import type { AppState } from '../../shared/types.ts';
import { getToken } from './api.ts';

interface Roots {
  root: string;
  hidden: string[];
  mainDir: string;
  /** セッション ID → 相対パスを数える場所（デバイスの上のセッションは無し） */
  bases: Map<string, string | undefined>;
}

let roots: Roots | null = null;

/** 状態が届くたびに App が呼ぶ */
export function setFileRoots(state: AppState): void {
  const bases = new Map<string, string | undefined>();
  if (state.main) bases.set(state.main.id, state.mainDir);
  for (const t of state.teams ?? []) bases.set(t.id, t.cwd);
  for (const s of state.sessions) bases.set(s.id, s.deviceId || !s.cwd ? undefined : s.cwd);
  roots = { root: state.files?.root ?? '', hidden: state.files?.hidden ?? [], mainDir: state.mainDir, bases };
}

export const fileRoot = (): string => roots?.root ?? '';

/** / 区切りの絶対パスにして、. と .. を畳む */
function normalizePath(p: string): string {
  const out: string[] = [];
  for (const part of p.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return `/${out.join('/')}`;
}

/** base（絶対パス）から p を数えた絶対パス */
const joinPath = (base: string, p: string): string => normalizePath(p.startsWith('/') ? p : `${base}/${p}`);

/** データの置き場所からの相対パス。範囲の外・見せない場所なら undefined */
export function dataRel(abs: string): string | undefined {
  const root = roots?.root;
  if (!root) return undefined;
  const r = normalizePath(root);
  const p = normalizePath(abs);
  if (p === r) return '';
  if (!p.startsWith(r === '/' ? '/' : `${r}/`)) return undefined;
  const rel = p.slice(r === '/' ? 1 : r.length + 1);
  if (roots!.hidden.includes(rel.split('/')[0])) return undefined;
  return rel;
}

/** 相対パスの親（'' はデータの置き場所そのもの） */
export const parentRel = (rel: string): string => rel.split('/').slice(0, -1).join('/');

/** 相対パスの中の name */
export const childRel = (rel: string, name: string): string => (rel ? `${rel}/${name}` : name);

/** 相対パス → 絶対パス */
export const dataAbs = (rel: string): string => (rel ? joinPath(fileRoot(), rel) : normalizePath(fileRoot()));

/** ファイル画面の経路（wouter に渡す形）。データの置き場所そのものは /files/（/files だけのときはメインのワークスペースを開く） */
export const filesRoute = (rel: string): string => `/files/${rel.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`;

/** 経路から相対パスを取り出す */
export function routeRel(location: string): string {
  const rest = location.replace(/^\/files\/?/, '');
  return rest
    .split('/')
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    })
    .join('/');
}

/** <img> など、ヘッダーを付けられない読み込みの URL にアクセストークンを添える */
export function withToken(url: string): string {
  const token = getToken();
  return token ? `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}` : url;
}

/** ファイル画面の画像の URL */
export const fileRawUrl = (rel: string): string => withToken(`/api/fs/raw?path=${encodeURIComponent(rel)}`);

/** そのセッションの相対パスを数える場所（作業ディレクトリ。メインとエージェントはワークスペース） */
export const sessionBase = (sessionId: string | undefined): string | undefined => (sessionId ? roots?.bases.get(sessionId) : undefined);

/** marked が %xx にした書き方を、元のパスに戻す（日本語や空白は %xx になる） */
export const decoded = (s: string): string => {
  try {
    return decodeURI(s);
  } catch {
    return s;
  }
};

/** リンク・画像の書き方を、ファイルの絶対パスに直す。URL（http: など）・ページ内リンクは undefined */
function hrefPath(href: string, base: string | undefined): string | undefined {
  const h = href.trim();
  if (!h || h.startsWith('#') || h.startsWith('?') || h.startsWith('//')) return undefined;
  let p: string;
  if (/^file:/i.test(h)) {
    try {
      p = decodeURIComponent(new URL(h).pathname);
    } catch {
      return undefined;
    }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(h)) {
    return undefined;
  } else {
    p = decoded(h);
  }
  if (p.startsWith('/api/')) return undefined;
  if (!p.startsWith('/') && !base) return undefined;
  return joinPath(base ?? '/', p);
}

/** Markdown のリンクを、ファイル画面へのリンク（#/files/…）に直す。範囲の外なら undefined（そのまま） */
export function fileLinkHref(href: string, base: string | undefined): string | undefined {
  const abs = hrefPath(href, base);
  if (!abs) return undefined;
  const rel = dataRel(abs);
  return rel === undefined ? undefined : `#${filesRoute(rel)}`;
}

/** ファイル画面の Markdown の画像の src（その .md のフォルダから数える）。範囲の外ならそのまま */
export function fileImageSrc(src: string, dir: string): string {
  const abs = hrefPath(src, dir);
  const rel = abs ? dataRel(abs) : undefined;
  return rel === undefined ? src : fileRawUrl(rel);
}

/** バイト数を読みやすく */
export function formatBytes(n: number | undefined): string {
  if (n === undefined) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}
