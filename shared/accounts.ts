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

  private read(): AccountsFile {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return { active: j.active, accounts: Array.isArray(j.accounts) ? j.accounts : [] };
    } catch {
      return { accounts: [] };
    }
  }

  private write(data: AccountsFile): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(`${this.file}.tmp`, `${JSON.stringify(data, null, 2)}\n`);
    fs.renameSync(`${this.file}.tmp`, this.file);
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
    if (!/^[\w-]+$/.test(id)) throw new Error(`アカウントの ID が変: ${id}`);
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
    if (!d.accounts.some((a) => a.id === id)) throw new Error(`アカウントが無い: ${id}`);
    d.active = id;
    this.write(d);
  }

  /** 登録を消し、フォルダ（ログイン）も消す */
  remove(id: string): void {
    const d = this.read();
    d.accounts = d.accounts.filter((a) => a.id !== id);
    if (d.active === id) d.active = d.accounts[0]?.id;
    this.write(d);
    fs.rmSync(this.dir(id), { recursive: true, force: true });
  }

  /** 登録しないまま終わった、新しいアカウントのフォルダを片づける */
  discard(id: string): void {
    if (!this.get(id)) fs.rmSync(this.dir(id), { recursive: true, force: true });
  }
}

/** リンクを張る（Windows はフォルダの近道）。もう同じ先を指していれば何もしない。中身のあるフォルダがあれば、上書きしない */
export function linkInto(target: string, link: string): void {
  try {
    const st = fs.lstatSync(link);
    if (st.isSymbolicLink()) {
      if (path.resolve(path.dirname(link), fs.readlinkSync(link)) === path.resolve(target)) return;
      fs.unlinkSync(link);
    } else if (st.isDirectory() && fs.readdirSync(link).length === 0) {
      fs.rmdirSync(link);
    } else {
      return;
    }
  } catch {
    // 無ければ作る
  }
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

/** JWT の中身（署名は確かめない。画面に出す名前を取るだけ） */
export function jwtClaims(token: string | undefined): Record<string, any> {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}
