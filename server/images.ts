// セッションの画像を画面に出す。
// セッションが Markdown に `![説明](パス)` と書けば、画面がそのパスを /api/sessions/<id>/image?path=… に直して読む。
// 出せるのは、ホームの中の画像ファイルだけ。ただし秘密の置き場所（下の「出さない場所」）は除く。
// 書かれたパスと、リンクをたどった先（実体）の両方で確かめるので、リンクで外や秘密の場所を指しても出ない。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionMeta } from '../shared/types.ts';
import type { App } from './app.ts';
import { configFile, type Config } from './config.ts';
import { mainDir } from './folder.ts';
import { HOME_DIR } from './migrate.ts';
import { sessionDir } from './transcript.ts';

/** 出せる画像の種類（拡張子 → Content-Type） */
export const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
};

/** これより大きいものは出さない */
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

export const imageType = (p: string): string | undefined => IMAGE_TYPES[path.extname(p).slice(1).toLowerCase()];

/**
 * 画像を返すときのヘッダー。
 * 直接開かれても中のスクリプトや外の読み込みが動かないようにする（SVG はスクリプトを持てる）。<img> での表示には効かない。
 * SVG は、直接開いたときは保存させる
 */
export function imageHeaders(type: string, name?: string): Record<string, string> {
  const svg = type === 'image/svg+xml';
  return {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'private, no-cache',
    ...(svg ? { 'Content-Disposition': `attachment${name ? `; filename*=UTF-8''${encodeURIComponent(name)}` : ''}` } : {}),
  };
}

/** プロバイダーが作った画像などを写して、画面に出す場所（セッションの記録の隣） */
export const mediaDir = (dataDir: string, id: string): string => path.join(sessionDir(dataDir, id), 'media');

const inside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

// ---- 出さない場所（ここ 1 か所で決める） ----

/**
 * iris のデータの中で出さないもの（設定・秘密・鍵・ログイン情報）。
 * plugins は丸ごと外すので、プロバイダーのログイン情報は、新しいプロバイダーでも何もしなくても外れる
 */
const DATA_SECRETS = ['config.json', 'secrets.json', 'ssh', 'gh', '.claude', '.codex', 'plugins', 'state', 'prompts'];

/**
 * 画像を出してよいかを決める場所の一覧。
 * - allow: この中だけ出す（ホーム。データの置き場所をホームの外に決めているときは、そこも）
 * - deny: 出さない（データの中の DATA_SECRETS と、設定ファイル）
 * - data: データの置き場所（deny を除いて出す）
 * - home: ホーム。データの置き場所を除き、ホーム直下の隠しファイル・隠しフォルダはすべて出さない
 *   （~/.ssh ~/.gnupg ~/.config ~/.local ~/.claude ~/.claude.json ~/.codex ~/.aws ~/.docker ~/.kube ~/.npmrc ~/.netrc ~/.git-credentials など。
 *   名前を挙げきれない新しい認証情報の置き場所も外れるように）
 */
function imageAreas(config: Config): { allow: string[]; deny: string[]; data: string[]; home: string } {
  const home = path.resolve(os.homedir());
  // ホームそのもの（やその上）をデータの置き場所にしていても、ホームの隠しファイルは出さない
  const data = [...new Set([config.dataDir, HOME_DIR].map((p) => path.resolve(p)))].filter((d) => !inside(d, home));
  const deny = [...data.flatMap((d) => DATA_SECRETS.map((n) => path.join(d, n))), path.resolve(configFile())];
  return { allow: [home, ...data], deny, data, home };
}

/** そのパスと、リンクをたどった先（あれば） */
function forms(p: string): string[] {
  try {
    const real = fs.realpathSync(p);
    return real === p ? [p] : [p, real];
  } catch {
    return [p];
  }
}

const within = (roots: string[], p: string): boolean => roots.some((r) => forms(r).some((f) => inside(f, p)));

/** その場所の画像を出してよいか。だめなら理由を返す（p は絶対パス。リンクはたどらずに見るので、実体でも呼ぶ） */
export function imageRefusal(config: Config, p: string): string | undefined {
  const a = imageAreas(config);
  if (!within(a.allow, p)) return 'ホームの外の画像は表示できません';
  if (within(a.deny, p)) return 'この場所の画像は表示できません';
  if (within(a.data, p)) return undefined;
  for (const h of forms(a.home)) {
    if (inside(h, p) && path.relative(h, p).split(path.sep)[0].startsWith('.')) return 'この場所の画像は表示できません';
  }
  return undefined;
}

export class ImageError extends Error {
  status: 403 | 404 | 413;
  constructor(status: 403 | 404 | 413, message: string) {
    super(message);
    this.status = status;
  }
}

/** そのセッションの作業ディレクトリ（iris 自身の上で動くときだけ。デバイスの上のパスは、ここからは読めない） */
const localCwd = (app: App, s: SessionMeta): string | undefined => (s.role === 'main' ? mainDir(app.config) : s.deviceId || !s.cwd ? undefined : s.cwd);

/** 画面から来たパスを、画像の実体のパスに直す。出せないものは ImageError を投げる */
export function resolveImage(app: App, s: SessionMeta, raw: string): { file: string; type: string } {
  let p = raw.trim();
  if (!p) throw new ImageError(403, 'パスを指定してください');
  if (p.startsWith('file://')) {
    try {
      p = decodeURIComponent(new URL(p).pathname);
    } catch {
      throw new ImageError(403, 'パスが正しくありません');
    }
  }
  if (p.includes('\0')) throw new ImageError(403, 'パスが正しくありません');
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
  // 相対パスは、そのセッションの作業ディレクトリ（メインはワークスペース）から数える
  const base = localCwd(app, s);
  if (!path.isAbsolute(p) && !base) throw new ImageError(403, 'デバイスの上のファイルは表示できません');
  const target = path.resolve(base ?? '/', p);
  if (!imageType(target)) throw new ImageError(403, '画像のファイルではありません');
  // 出せない場所なら、あるかどうかも教えない
  const lexical = imageRefusal(app.config, target);
  if (lexical) throw new ImageError(403, lexical);
  let real: string;
  try {
    real = fs.realpathSync(target);
  } catch {
    throw new ImageError(404, '画像が見つかりません');
  }
  const refusal = imageRefusal(app.config, real);
  if (refusal) throw new ImageError(403, refusal);
  // 実体の拡張子でも確かめる（画像の名前のリンクで、ほかのファイルを読ませない）
  const type = imageType(real);
  if (!type) throw new ImageError(403, '画像のファイルではありません');
  const st = fs.statSync(real);
  if (!st.isFile()) throw new ImageError(404, '画像が見つかりません');
  if (st.size > MAX_IMAGE_BYTES) throw new ImageError(413, `画像が大きすぎます（${MAX_IMAGE_BYTES / 1024 / 1024}MB まで）`);
  return { file: real, type };
}
