// 画面から見られるファイルの範囲（画像の表示とファイル画面で共通。範囲の判定と除外はここ 1 か所で決める）。
// 見られるのは iris のデータの置き場所（config.dataDir。既定 ~/.iris）の中だけ。その中でも秘密の置き場所（HIDDEN_ENTRIES）と設定ファイルは除く。
// 書かれたパス（.. を畳んだもの）と、リンクをたどった先（実体）の両方で確かめるので、リンクや .. で外や秘密の場所へは出られない。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FileEntry, FileListing, FileContent } from '../shared/types.ts';
import { configFile, type Config } from './config.ts';

/**
 * データの置き場所の直下で、見せないもの（設定・秘密・鍵・ログイン情報・内部の状態）。
 * plugins は丸ごと外すので、プロバイダーのログイン情報は、新しいプロバイダーでも何もしなくても外れる
 */
export const HIDDEN_ENTRIES = ['config.json', 'secrets.json', 'ssh', 'gh', '.claude', '.codex', 'plugins', 'state', 'prompts'];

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

/** これより大きい画像は出さない */
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

/** これより大きいテキストは中身を返さない（画面には「表示できません」とサイズだけ出す） */
export const MAX_TEXT_BYTES = 1024 * 1024;

/** 一覧に出す数の上限 */
const MAX_ENTRIES = 2000;

export class FileError extends Error {
  status: 400 | 403 | 404 | 413;
  constructor(status: 400 | 403 | 404 | 413, message: string) {
    super(message);
    this.status = status;
  }
}

const inside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

const realOf = (p: string): string | undefined => {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
};

/** そのパスと、リンクをたどった先（あれば） */
const forms = (p: string): string[] => {
  const real = realOf(p);
  return real && real !== p ? [p, real] : [p];
};

/** 見てよい範囲。roots: データの置き場所（書き方と実体）/ deny: 見せない場所（書き方と実体）/ homeDots: ホーム直下の隠しファイルを外す場所 */
export interface FileArea {
  roots: string[];
  deny: string[];
  homeDots: string[];
}

export function fileArea(config: Config): FileArea {
  const roots = forms(path.resolve(config.dataDir));
  const deny = new Set([...roots.flatMap((r) => HIDDEN_ENTRIES.flatMap((n) => forms(path.join(r, n)))), ...forms(path.resolve(configFile()))]);
  // データの置き場所をホーム（やその上）にしているときは、ホーム直下の隠しファイル・隠しフォルダ（~/.ssh ~/.config など）も出さない
  const homeDots = forms(path.resolve(os.homedir())).filter((h) => roots.some((r) => inside(r, h)));
  return { roots, deny: [...deny], homeDots };
}

/** その場所を見てよいか。だめなら理由を返す（p は .. を畳んだ絶対パス。リンクはたどらずに見るので、実体でも呼ぶ） */
export function fileRefusal(a: FileArea, p: string): string | undefined {
  if (!a.roots.some((r) => inside(r, p))) return 'iris のデータの外は表示できません';
  if (a.deny.some((d) => inside(d, p))) return 'この場所は表示できません';
  for (const h of a.homeDots) {
    if (inside(h, p) && p !== h && path.relative(h, p).split(path.sep)[0].startsWith('.')) return 'この場所は表示できません';
  }
  return undefined;
}

export interface Located {
  area: FileArea;
  /** 書き方のパス（.. を畳んだ絶対パス） */
  path: string;
  /** 実体のパス */
  real: string;
  stat: fs.Stats;
  /** データの置き場所からの相対パス（区切りは /。置き場所そのものは ''） */
  rel: string;
}

/** データの置き場所からの相対パス */
const relOf = (a: FileArea, p: string): string => {
  const root = a.roots.find((r) => inside(r, p)) ?? a.roots[0];
  return path.relative(root, p).split(path.sep).join('/');
};

/**
 * パス（絶対パスか、データの置き場所からの相対パス）を確かめて、実体を返す。見てはいけないものは FileError を投げる。
 * 見てはいけない場所は、あるかどうかも教えない（存在を調べる前に、書き方で断る）
 */
export function locate(config: Config, raw: string): Located {
  if (raw.includes('\0')) throw new FileError(400, 'パスが正しくありません');
  const area = fileArea(config);
  const p = path.resolve(area.roots[0], raw);
  const lexical = fileRefusal(area, p);
  if (lexical) throw new FileError(403, lexical);
  const real = realOf(p);
  if (!real) throw new FileError(404, '見つかりません');
  const refusal = fileRefusal(area, real);
  if (refusal) throw new FileError(403, refusal);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new FileError(404, '見つかりません');
  }
  return { area, path: p, real, stat, rel: relOf(area, p) };
}

/** フォルダの中身。見せないもの・切れたリンク・範囲の外を指すリンクは出さない */
export function listDir(config: Config, raw: string): FileListing {
  const at = locate(config, raw);
  if (!at.stat.isDirectory()) throw new FileError(400, 'フォルダではありません');
  const entries: FileEntry[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(at.real);
  } catch {
    throw new FileError(403, 'フォルダを読み込めませんでした');
  }
  for (const name of names) {
    const child = path.join(at.path, name);
    if (fileRefusal(at.area, child)) continue;
    const real = realOf(child);
    if (!real || fileRefusal(at.area, real)) continue;
    let st: fs.Stats;
    try {
      st = fs.statSync(real);
    } catch {
      continue;
    }
    if (!st.isDirectory() && !st.isFile()) continue;
    entries.push({ name, dir: st.isDirectory(), size: st.isFile() ? st.size : undefined, mtime: st.mtime.toISOString() });
  }
  entries.sort((x, y) => Number(y.dir) - Number(x.dir) || x.name.localeCompare(y.name, 'ja', { numeric: true }));
  return { path: at.rel, entries: entries.slice(0, MAX_ENTRIES), truncated: entries.length > MAX_ENTRIES || undefined };
}

export const imageType = (p: string): string | undefined => IMAGE_TYPES[path.extname(p).slice(1).toLowerCase()];

const MARKDOWN_EXT = new Set(['md', 'markdown', 'mdx']);

/** バイナリか（NUL を含む・UTF-8 として読めない） */
function decodeText(buf: Buffer): string | undefined {
  if (buf.includes(0)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, '');
  } catch {
    return undefined;
  }
}

/** ファイルの中身（テキストは JSON の文字列で返す。画像は種類だけ返し、中身は rawImage で読む。フォルダは kind: 'dir' だけ） */
export function readFileContent(config: Config, raw: string): FileContent {
  const at = locate(config, raw);
  const base = { path: at.rel, name: path.basename(at.path), size: at.stat.size, mtime: at.stat.mtime.toISOString() };
  if (at.stat.isDirectory()) return { ...base, size: 0, kind: 'dir' };
  if (!at.stat.isFile()) throw new FileError(404, '見つかりません');
  // 種類は実体の名前で決める（画像の名前のリンクで、ほかのファイルを画像として読ませない）
  if (imageType(at.real)) return { ...base, kind: at.stat.size > MAX_IMAGE_BYTES ? 'large' : 'image' };
  if (at.stat.size > MAX_TEXT_BYTES) return { ...base, kind: 'large' };
  let buf: Buffer;
  try {
    buf = fs.readFileSync(at.real);
  } catch {
    throw new FileError(403, 'ファイルを読み込めませんでした');
  }
  const text = decodeText(buf);
  if (text === undefined) return { ...base, kind: 'binary' };
  return { ...base, kind: MARKDOWN_EXT.has(path.extname(at.real).slice(1).toLowerCase()) ? 'markdown' : 'text', text };
}

/** 画像の実体と種類。画像でないもの・大きすぎるものは断る */
export function rawImage(config: Config, raw: string): { file: string; type: string } {
  const at = locate(config, raw);
  const type = imageType(at.real);
  if (!type) throw new FileError(403, '画像のファイルではありません');
  if (!at.stat.isFile()) throw new FileError(404, '見つかりません');
  if (at.stat.size > MAX_IMAGE_BYTES) throw new FileError(413, `画像が大きすぎます（${MAX_IMAGE_BYTES / 1024 / 1024}MB まで）`);
  return { file: at.real, type };
}
