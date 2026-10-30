// Codex プラグインのログイン（ChatGPT のアカウント）。

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { LoginState } from '../../shared/plugin.ts';

/** 端末の飾り（色・カーソル移動など）を落とす。Claude Code は空白をカーソルの横移動（ESC[nG）で描くので、空白に戻す */
const plain = (s: string) =>
  s
    .replace(/\x1b\[\d*G/g, ' ')
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?>]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[78=>]/g, '')
    .replace(/\r/g, '');

/** 画面の終わりの数行。トークンらしきものは伏せる */
const tail = (s: string) =>
  s
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-…（伏せた）')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(-8)
    .join('\n');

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
  constructor(codexJs: string, codexHome: string, onDone: () => void, onFail: () => void = () => {}) {
    this.codexJs = codexJs;
    this.codexHome = codexHome;
    this.onDone = onDone;
    this.onFail = onFail;
  }

  /** ログインしてあるか（`codex login status` に聞く） */
  async loggedIn(): Promise<boolean> {
    if (!fs.existsSync(path.join(this.codexHome, 'auth.json'))) return false;
    return new Promise((resolve) => {
      const c = spawn(process.execPath, [this.codexJs, 'login', 'status'], { env: { ...process.env, CODEX_HOME: this.codexHome }, stdio: 'ignore' });
      c.on('exit', (code) => resolve(code === 0));
      c.on('error', () => resolve(false));
    });
  }

  async start(): Promise<LoginState> {
    this.stop();
    fs.mkdirSync(this.codexHome, { recursive: true });
    this.out = '';
    this.state = { status: 'starting', message: 'Codex を起こしている…' };
    const child = spawn(process.execPath, [this.codexJs, 'login', '--device-auth'], {
      env: { ...process.env, CODEX_HOME: this.codexHome, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    const read = (b: Buffer) => {
      this.out += b.toString();
      const s = plain(this.out);
      const url = s.match(/https:\/\/\S+\/device\b\S*/)?.[0];
      const code = s.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/)?.[0];
      if (this.state.status === 'starting' && url && code) this.state = { status: 'waiting', url, code, message: 'URL を開き、コードを入れて許可する（15分以内）' };
    };
    child.stdout!.on('data', read);
    child.stderr!.on('data', read);
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = undefined;
      if (code === 0 && fs.existsSync(path.join(this.codexHome, 'auth.json'))) {
        // 登録の途中の失敗（その間にアカウントが消された等）で、プロセスごと落ちないように
        try {
          this.onDone();
          this.state = { status: 'done', message: 'ログインした' };
        } catch (e) {
          this.state = { status: 'error', message: `ログインを登録できなかった: ${(e as Error).message}` };
        }
      } else {
        this.state = { status: 'error', message: `ログインが終わらないまま止まった。\n${tail(plain(this.out))}`.trim() };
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

