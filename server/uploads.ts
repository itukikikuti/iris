// 画面から預かったファイルの置き場。
// 置いたパスをそのままメッセージに添えるので、セッションは Read でそのまま開ける。

import fs from 'node:fs';
import path from 'node:path';
import type { UploadedFile } from '../shared/types.ts';
import type { Config } from './config.ts';
import { localDate, shortId } from './util.ts';

/** これより大きいファイルは断る */
export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;

export function uploadsDir(config: Config): string {
  return path.join(config.dataDir, 'uploads');
}

/** 名前の長さの上限（後ろを残す）。文字数（UTF-16）と、ファイル名の上限（255バイト）に収まるバイト数の両方で切る */
const NAME_MAX_UNITS = 120;
const NAME_MAX_BYTES = 200;

/** 画面から来た名前を、置ける名前に直す（道は持たせない） */
function safeName(name: string): string {
  const base = path
    .basename(name || 'file')
    // 制御文字（DEL・C1 も）と、表示の向きを変える文字（拡張子を偽って見せられる）も落とす
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069/\\]/g, '_')
    .trim();
  if (!base || base === '.' || base === '..') return 'file';
  if (base.length <= NAME_MAX_UNITS && Buffer.byteLength(base) <= NAME_MAX_BYTES) return base;
  // 後ろから1文字（コードポイント）ずつ残す（サロゲートペアを割らない）
  const cps = [...base];
  let out = '';
  let bytes = 0;
  for (let i = cps.length - 1; i >= 0; i--) {
    const b = Buffer.byteLength(cps[i]);
    if (out.length + cps[i].length > NAME_MAX_UNITS || bytes + b > NAME_MAX_BYTES) break;
    out = cps[i] + out;
    bytes += b;
  }
  return out || 'file';
}

/** 預かって、置いた場所を返す */
export async function saveUpload(config: Config, file: File): Promise<UploadedFile> {
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(`ファイルが大きすぎます（${Math.round(file.size / 1024 / 1024)}MB）。${MAX_UPLOAD_BYTES / 1024 / 1024}MB まで添付できます`);
  }
  const name = safeName(file.name);
  const dir = path.join(uploadsDir(config), localDate(new Date(), config.timezone));
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${shortId()}-${name}`);
  fs.writeFileSync(target, Buffer.from(await file.arrayBuffer()));
  return { path: target, name, size: file.size };
}

/** 画面から来たパスが、本当に預かり所の中にあるかを確かめる */
export function checkFiles(config: Config, input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input) || input.some((p) => typeof p !== 'string')) throw new Error('添付ファイルの指定が正しくありません');
  const root = `${uploadsDir(config)}${path.sep}`;
  return input.map((raw) => {
    const p = path.resolve(raw);
    if (!p.startsWith(root)) throw new Error(`アップロード先の外のファイルは添付できません: ${raw}`);
    // 中に置かれたシンボリックリンクで外を指せないよう、実体の場所でも確かめる（預かり所そのものがリンクの場合もあるので、両方とも実体で比べる）
    let real: string;
    let realRoot: string;
    try {
      real = fs.realpathSync(p);
      realRoot = `${fs.realpathSync(uploadsDir(config))}${path.sep}`;
    } catch {
      throw new Error(`添付ファイルが見つかりません: ${raw}`);
    }
    if (!real.startsWith(realRoot)) throw new Error(`アップロード先の外のファイルは添付できません: ${raw}`);
    if (!fs.statSync(real).isFile()) throw new Error(`添付できるのはファイルのみです: ${raw}`);
    return p;
  });
}

/** 本文のうしろに、預かったファイルの一覧を足す */
export function withAttachments(text: string, files: string[]): string {
  if (!files.length) return text;
  const block = `【添付ファイル】\n${files.map((f) => `- ${f}`).join('\n')}`;
  return text ? `${text}\n\n${block}` : block;
}

/** 添付だけを送ったときの題名に使う */
export function attachmentNames(files: string[]): string {
  return files.map((f) => path.basename(f).replace(/^[0-9a-f]{8}-/, '')).join('、');
}
