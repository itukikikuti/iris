// 画面から預かったファイルの置き場。
// 置いたパスをそのままメッセージに添えるので、セッションは Read でそのまま開ける。

import fs from 'node:fs';
import path from 'node:path';
import type { UploadedFile } from '../shared/types.ts';
import type { Config } from './config.ts';
import { localDate, shortId } from './util.ts';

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

// 大きさの上限は設けず、画面は小分けにして送る（Cloudflare Tunnel の1回の本文の上限を越えないため）。
// 途中のファイルは uploads-partial に追記していき、最後のかけらが届いたら uploads/<日付>/ へ移す。

interface Pending {
  name: string;
  size: number;
  file: string;
  received: number;
  busy: boolean;
}

const pending = new Map<string, Pending>();
/** これより長く放っておかれた途中のファイルは捨てる */
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

const pendingDir = (config: Config) => path.join(config.dataDir, 'uploads-partial');

/** 放っておかれた途中のファイル（再起動で持ち主が消えたものも）を片づける */
function sweepPending(config: Config): void {
  const dir = pendingDir(config);
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const p = path.join(dir, f);
    if (Date.now() - fs.statSync(p).mtimeMs < PENDING_TTL_MS) continue;
    fs.rmSync(p, { force: true });
    pending.delete(f);
  }
}

/** 受け取りを始める。かけらを送るときの id を返す */
export function startUpload(config: Config, input: { name?: unknown; size?: unknown }): { id: string } {
  const size = Number(input.size);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('ファイルの大きさが正しくありません');
  sweepPending(config);
  fs.mkdirSync(pendingDir(config), { recursive: true });
  const id = `${shortId()}${shortId()}`;
  const file = path.join(pendingDir(config), id);
  fs.writeFileSync(file, '');
  pending.set(id, { name: safeName(String(input.name ?? '')), size, file, received: 0, busy: false });
  return { id };
}

/**
 * offset の位置からかけらを書く。受け取り済みより前の offset なら、そこから書き直す（送り直し）。
 * 全部届いたら置き場へ移し、添付の情報を返す
 */
export function appendUpload(config: Config, id: string, offset: number, chunk: ArrayBuffer): { received: number; file?: UploadedFile } {
  const up = pending.get(id);
  if (!up) throw new Error('アップロードが見つかりません。もう一度添付してください');
  if (up.busy) throw new Error('前のデータを受信中です');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > up.received) throw new Error('送信位置が正しくありません');
  if (offset + chunk.byteLength > up.size) throw new Error('ファイルの大きさが最初の指定と違います');
  up.busy = true;
  try {
    const fd = fs.openSync(up.file, 'r+');
    try {
      fs.writeSync(fd, new Uint8Array(chunk), 0, chunk.byteLength, offset);
      fs.ftruncateSync(fd, offset + chunk.byteLength);
    } finally {
      fs.closeSync(fd);
    }
    up.received = offset + chunk.byteLength;
    if (up.received < up.size) return { received: up.received };
    const dir = path.join(uploadsDir(config), localDate(new Date(), config.timezone));
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${shortId()}-${up.name}`);
    fs.renameSync(up.file, target);
    pending.delete(id);
    return { received: up.received, file: { path: target, name: up.name, size: up.size } };
  } finally {
    up.busy = false;
  }
}

/** 途中でやめたものを捨てる */
export function cancelUpload(id: string): void {
  const up = pending.get(id);
  if (!up || up.busy) return;
  fs.rmSync(up.file, { force: true });
  pending.delete(id);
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
