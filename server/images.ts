// セッションの画像を画面に出す。
// セッションが Markdown に `![説明](パス)` と書けば、画面がそのパスを /api/sessions/<id>/image?path=… に直して読む。
// 出せる場所はファイル画面と同じ（files.ts が決める: iris のデータの置き場所の中だけ。秘密の置き場所は除く）。

import os from 'node:os';
import path from 'node:path';
import type { SessionMeta } from '../shared/types.ts';
import type { App } from './app.ts';
import { FileError, IMAGE_TYPES, MAX_IMAGE_BYTES, imageType, rawImage } from './files.ts';
import { leadDir } from './folder.ts';
import { sessionDir } from './transcript.ts';

export { IMAGE_TYPES, MAX_IMAGE_BYTES, imageType };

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

/** プロバイダーが作った画像などを写して、画面に出す場所（セッションの記録の隣。データの置き場所の中なので、そのまま出せる） */
export const mediaDir = (dataDir: string, id: string): string => path.join(sessionDir(dataDir, id), 'media');

/** 画像の API の失敗（ファイル画面と同じ形） */
export { FileError as ImageError };

/** そのセッションの作業ディレクトリ（iris 自身の上で動くときだけ。デバイスの上のパスは、ここからは読めない） */
const localCwd = (app: App, s: SessionMeta): string | undefined => (s.role === 'main' ? leadDir(app.config, s) : s.deviceId || !s.cwd ? undefined : s.cwd);

/** 画面から来たパスを、画像の実体のパスに直す。出せないものは FileError を投げる */
export function resolveImage(app: App, s: SessionMeta, raw: string): { file: string; type: string } {
  let p = raw.trim();
  if (!p) throw new FileError(403, 'パスを指定してください');
  if (p.startsWith('file://')) {
    try {
      p = decodeURIComponent(new URL(p).pathname);
    } catch {
      throw new FileError(403, 'パスが正しくありません');
    }
  }
  if (p.includes('\0')) throw new FileError(403, 'パスが正しくありません');
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
  // 相対パスは、そのセッションの作業ディレクトリ（メインとエージェントはワークスペース）から数える
  const base = localCwd(app, s);
  if (!path.isAbsolute(p) && !base) throw new FileError(403, 'デバイスの上のファイルは表示できません');
  const target = path.resolve(base ?? '/', p);
  if (!imageType(target)) throw new FileError(403, '画像のファイルではありません');
  // 範囲・秘密の判定、実体の拡張子・大きさは、ファイル画面と同じ関数で確かめる
  return rawImage(app.config, target);
}
