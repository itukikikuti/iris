// 頭（プラグイン）のアカウントの置き場所。Orca と同じ考え方で、アカウントごとに専用のフォルダを持ち、
// その頭を起こすときに、使うアカウントのフォルダ（Claude なら CLAUDE_CONFIG_DIR、Codex なら CODEX_HOME）を向ける。
//
//   <プラグインの置き場所>/accounts.json      どのアカウントがあって、どれを使うか
//   <プラグインの置き場所>/accounts/<ID>/     そのアカウントのフォルダ（ログインはここに入る）
//
// 切り替えても、ログインし直さない。切り替えは次に起こすものから効く（動いているものは、そのまま）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile, writeJsonFile } from './jsonfile.ts';
import type { UsageSnapshot } from './types.ts';

export interface AccountMeta {
  id: string;
  /** 画面に出す名前（メールアドレスなど） */
  label: string;
  /** ログインの種類（プラグインが決める。例: Claude の oauth と token） */
  kind: string;
  createdAt: string;
  /** 契約の種類など、名前の横に添えるもの */
  detail?: string;
  /** 最後に覗いた使用量 */
  usage?: UsageSnapshot;
  /** 最後に使用量を覗けなかった理由 */
  usageError?: string;
}

interface AccountsFile {
  active?: string;
  accounts: AccountMeta[];
}

export class AccountStore {
  private file: string;
  private root: string;

  constructor(home: string) {
    this.file = path.join(home, 'accounts.json');
    this.root = path.join(home, 'accounts');
  }

  /** 壊れていたら、元の中身を残したうえで空として読む（readJsonFile） */
  private read(): AccountsFile {
    const j = readJsonFile<Partial<AccountsFile> | null>(this.file, null);
    return { active: j?.active, accounts: Array.isArray(j?.accounts) ? j.accounts : [] };
  }

  /** メールアドレスや使用量が入るので、本人だけが読めるようにする */
  private write(data: AccountsFile): void {
    writeJsonFile(this.file, data, { mode: 0o600, trailingNewline: true });
  }

  list(): AccountMeta[] {
    return this.read().accounts;
  }

  get(id: string): AccountMeta | undefined {
    return this.list().find((a) => a.id === id);
  }

  /** 使うアカウント（決めていなければ、最初のもの） */
  active(): AccountMeta | undefined {
    const d = this.read();
    return d.accounts.find((a) => a.id === d.active) ?? d.accounts[0];
  }

  /** そのアカウントのフォルダ */
  dir(id: string): string {
    if (!/^[\w-]+$/.test(id)) throw new Error(`アカウントの ID が正しくありません: ${id}`);
    return path.join(this.root, id);
  }

  /** まだ登録していない、新しいアカウントのための ID とフォルダ（ログインが済んだら add で登録する） */
  reserve(): { id: string; dir: string } {
    const id = crypto.randomBytes(6).toString('hex');
    const dir = this.dir(id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return { id, dir };
  }

  /** 登録して、使うアカウントにする */
  add(meta: Omit<AccountMeta, 'createdAt'>): AccountMeta {
    const d = this.read();
    const full: AccountMeta = { ...meta, createdAt: new Date().toISOString() };
    d.accounts = [...d.accounts.filter((a) => a.id !== meta.id), full];
    d.active = full.id;
    this.write(d);
    return full;
  }

  update(id: string, patch: Partial<AccountMeta>): void {
    const d = this.read();
    d.accounts = d.accounts.map((a) => (a.id === id ? { ...a, ...patch, id } : a));
    this.write(d);
  }

  activate(id: string): void {
    const d = this.read();
    if (!d.accounts.some((a) => a.id === id)) throw new Error(`アカウントが見つかりません: ${id}`);
    d.active = id;
    this.write(d);
  }

  /** 登録を消し、フォルダ（ログイン）も消す */
  remove(id: string): void {
    const dir = this.dir(id);
    const d = this.read();
    d.accounts = d.accounts.filter((a) => a.id !== id);
    if (d.active === id) d.active = d.accounts[0]?.id;
    this.write(d);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  /** 登録しないまま終わった、新しいアカウントのフォルダを片づける */
  discard(id: string): void {
    if (!this.get(id)) fs.rmSync(this.dir(id), { recursive: true, force: true });
  }
}

/** link から見た target の相対パス（データの置き場所ごと動かしても、docker の中と外でパスが違っても、切れないように） */
function relTarget(target: string, link: string): string {
  return path.relative(path.dirname(path.resolve(link)), path.resolve(target)) || '.';
}

/** フォルダへのリンクを張る（Windows はフォルダの近道）。target は相対で書く */
export function symlinkDir(target: string, link: string): void {
  fs.symlinkSync(relTarget(target, link), link, process.platform === 'win32' ? 'junction' : 'dir');
}

/**
 * リンクを張る。もう同じ先を指していれば何もしない（絶対パスで張った古いリンクは相対に張り直す。Windows の近道はいつも絶対パスなのでそのまま）。
 * 切れたリンクや別の先を指すリンクは張り直す。中身のあるフォルダや普通のファイルがあれば、上書きしない（そのことを記録に残す）。
 */
export function linkInto(target: string, link: string): void {
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(link);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (st?.isSymbolicLink()) {
    const cur = fs.readlinkSync(link);
    const same = path.resolve(path.dirname(link), cur) === path.resolve(target);
    if (same && (process.platform === 'win32' || !path.isAbsolute(cur))) return;
    fs.unlinkSync(link);
  } else if (st?.isDirectory() && fs.readdirSync(link).length === 0) {
    fs.rmdirSync(link);
  } else if (st) {
    console.error(`[iris] ${link} に中身があるので、${target} へのリンクにしなかった`);
    return;
  }
  fs.mkdirSync(path.dirname(link), { recursive: true });
  symlinkDir(target, link);
}

/** JWT の中身（署名は確かめない。画面に出す名前を取るだけ）。T は読みたい欄の形（確かめてはいないので、どの欄も無いことがある） */
export function jwtClaims<T extends object = Record<string, unknown>>(token: string | undefined): Partial<T> {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}
