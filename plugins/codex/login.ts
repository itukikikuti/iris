// Codex プラグインのログイン（ChatGPT のアカウント）。

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { LoginState } from '../../shared/plugin.ts';
import { plain, tail } from '../../shared/term.ts';

/** その CODEX_HOME でログインしてあるか（`codex login status` に聞く） */
export async function codexLoggedIn(codexJs: string, codexHome: string): Promise<boolean> {
  if (!fs.existsSync(path.join(codexHome, 'auth.json'))) return false;
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [codexJs, 'login', 'status'], { env: { ...process.env, CODEX_HOME: codexHome }, stdio: 'ignore' });
    c.on('exit', (code) => resolve(code === 0));
    c.on('error', () => resolve(false));
  });
}

/**
 * Codex のログイン（ChatGPT のアカウント）。`codex login --device-auth` を動かす。
 * Codex は URL とコードを出して待ち、人がその URL でコードを入れて許可すると、ログインを書いて自分で終わる。
 * 端末は要らない。ログインは iris 専用の置き場所（CODEX_HOME）に書かれる
 */
export class CodexLogin {
  state: LoginState = { status: 'idle' };
  private child: ChildProcess | undefined;
  private out = '';
  private codexHome: string;
  private onDone: () => void;
  private onFail: () => void;

  private codexJs: string;

  /** onDone はログインできたら、onFail は止まったら呼ぶ（新しいアカウントのフォルダを片づける） */
  constructor(codexJs: string, codexHome: string, onDone: () => void, onFail: () => void) {
    this.codexJs = codexJs;
    this.codexHome = codexHome;
    this.onDone = onDone;
    this.onFail = onFail;
  }

  async start(): Promise<LoginState> {
    this.stop();
    fs.mkdirSync(this.codexHome, { recursive: true });
    this.out = '';
    this.state = { status: 'starting', message: 'Codex を起動中…' };
    const child = spawn(process.execPath, [this.codexJs, 'login', '--device-auth'], {
      env: { ...process.env, CODEX_HOME: this.codexHome, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    const read = (b: Buffer) => {
      this.out = (this.out + b.toString()).slice(-16_000);
      const s = plain(this.out);
      const url = s.match(/https:\/\/\S+\/device\b\S*/)?.[0];
      const code = s.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/)?.[0];
      if (this.state.status === 'starting' && url && code) this.state = { status: 'waiting', url, code, message: 'URL を開き、コードを入力して許可してください（15分以内）' };
    };
    child.stdout!.on('data', read);
    child.stderr!.on('data', read);
    // 起こせなかったとき。聞き手が無いとプロセスごと落ちる
    child.on('error', (e) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.state = { status: 'error', message: `Codex を起動できませんでした: ${e.message}` };
      this.onFail();
    });
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = undefined;
      if (code === 0 && fs.existsSync(path.join(this.codexHome, 'auth.json'))) {
        // 登録の途中の失敗（その間にアカウントが消された等）で、プロセスごと落ちないように
        try {
          this.onDone();
          this.state = { status: 'done', message: 'ログインしました' };
        } catch (e) {
          this.state = { status: 'error', message: `ログイン情報を保存できませんでした: ${(e as Error).message}` };
        }
      } else {
        this.state = { status: 'error', message: `ログインが完了しないまま停止しました。\n${tail(plain(this.out))}`.trim() };
        this.onFail();
      }
    });
    for (let i = 0; i < 60 && this.state.status === 'starting'; i++) await new Promise((r) => setTimeout(r, 250));
    return this.state;
  }

  stop(): void {
    const child = this.child;
    this.child = undefined;
    child?.kill('SIGTERM');
  }
}

