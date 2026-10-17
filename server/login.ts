// 画面から Claude にログインする（長期のトークンを作って預かる）。
//
// 同梱の Claude Code の `claude setup-token` を、擬似端末（script コマンド）の中で動かす。
//   1. setup-token がサインインの URL を出して、コードの貼り付けを待つ → URL を画面に出す
//   2. 人がその URL で許可し、出てきたコードを画面に貼る → setup-token に打ち込む
//   3. setup-token が出したトークンを読み取り、秘密の置き場所に入れる（画面には返さない）
// 擬似端末が要るのは、setup-token が端末でないと動かない作りのため。script が無い環境（Windows など）では使えない。

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { APP_DIR } from './config.ts';

export type LoginStatus = 'idle' | 'starting' | 'waiting' | 'checking' | 'done' | 'error';

export interface LoginState {
  status: LoginStatus;
  /** 開いて許可してもらう URL */
  url?: string;
  /** URL の先で入れてもらうコード（Codex） */
  code?: string;
  message?: string;
}

/** 擬似端末の幅。狭いと URL が折り返されて読み取れない */
const COLS = 2000;
/** 誰も貼らないまま放っておかれたら止める */
const TIMEOUT_MS = 10 * 60_000;

/** 端末の飾り（色・カーソル移動など）を落とす。Claude Code は空白をカーソルの横移動（ESC[nG）で描くので、空白に戻す */
const plain = (s: string) =>
  s
    .replace(/\x1b\[\d*G/g, ' ')
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?>]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[78=>]/g, '')
    .replace(/\r/g, '');

const TOKEN = /sk-ant-oat\d*-[A-Za-z0-9_-]{20,}/;

/** 出力からトークンを探す。飾りを落とした形・生の形・空白を詰めた形（途中でカーソルが動いて割れていても）の順に見る */
function findToken(raw: string, s: string): string | undefined {
  const found = s.match(TOKEN)?.[0] ?? raw.match(TOKEN)?.[0] ?? s.replace(/\s+/g, '').match(TOKEN)?.[0];
  if (found) return found;
  // 端末のクリップボードへ写す合図（OSC 52、中身は base64）で渡されることもある
  for (const m of raw.matchAll(/\x1b\]52;[^;]*;([A-Za-z0-9+/=]+)/g)) {
    const t = Buffer.from(m[1], 'base64').toString('utf8').match(TOKEN)?.[0];
    if (t) return t;
  }
  return undefined;
}

/** 画面の終わりの数行。トークンらしきものは伏せる */
const tail = (s: string) =>
  s
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-…（伏せた）')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(-8)
    .join('\n');

/** 同梱の Claude Code の場所 */
function bundledClaude(): string | undefined {
  const dir = path.join(APP_DIR, 'node_modules', '@anthropic-ai');
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const names = [`claude-agent-sdk-${process.platform}-${arch}`, `claude-agent-sdk-${process.platform}-${arch}-musl`];
  for (const n of names) {
    for (const exe of ['claude', 'claude.exe']) {
      const p = path.join(dir, n, exe);
      if (fs.existsSync(p)) return p;
    }
  }
  return undefined;
}

export class ClaudeLogin {
  state: LoginState = { status: 'idle' };
  private child: ChildProcess | undefined;
  private out = '';
  private timer: NodeJS.Timeout | undefined;
  /** トークンを読み取れたら呼ぶ */
  private onToken: (token: string) => void;
  private onChange: () => void;

  constructor(onToken: (token: string) => void, onChange: () => void) {
    this.onToken = onToken;
    this.onChange = onChange;
  }

  private set(s: LoginState): void {
    this.state = s;
    this.onChange();
  }

  /** setup-token を起こし、URL が出るのを待つ */
  async start(): Promise<LoginState> {
    this.stop();
    const claude = bundledClaude();
    if (!claude) throw new Error('同梱の Claude Code が見つからない');
    if (process.platform === 'win32' || !fs.existsSync('/usr/bin/script')) {
      throw new Error('この環境では画面からログインできない（script コマンドが無い）。Claude Code の入ったマシンで `claude setup-token` を実行し、出たトークンを貼る');
    }
    this.out = '';
    this.set({ status: 'starting', message: 'Claude Code を起こしている…' });
    const cmd = `stty cols ${COLS} rows 50 2>/dev/null; exec '${claude.replace(/'/g, `'\\''`)}' setup-token`;
    const child = spawn('script', ['-qfec', cmd, '/dev/null'], {
      cwd: APP_DIR,
      env: { ...process.env, TERM: 'xterm-256color', COLUMNS: String(COLS), BROWSER: 'true' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    const read = (b: Buffer) => this.read(b.toString());
    child.stdout!.on('data', read);
    child.stderr!.on('data', read);
    child.on('exit', () => {
      if (this.child !== child) return;
      this.child = undefined;
      clearTimeout(this.timer);
      if (this.state.status !== 'done') {
        // 終わる前にトークンが出ていたら、それを預かる（出してすぐ終わる作りでも取りこぼさない）
        const token = this.state.status === 'checking' ? findToken(this.out, plain(this.out)) : undefined;
        if (token) {
          this.onToken(token);
          this.set({ status: 'done', message: 'ログインした。トークンを預かった' });
          return;
        }
        this.set({ status: 'error', message: `ログインが終わらないまま止まった。\n${tail(plain(this.out))}`.trim() });
      }
    });
    this.timer = setTimeout(() => {
      this.stop();
      this.set({ status: 'error', message: '時間切れ（10分）。もう一度始めて' });
    }, TIMEOUT_MS);

    // URL が出るまで少し待って返す（出なければ、そのときの様子を返す）
    for (let i = 0; i < 60 && this.state.status === 'starting'; i++) await new Promise((r) => setTimeout(r, 250));
    return this.state;
  }

  private read(text: string): void {
    this.out += text;
    const s = plain(this.out);
    if (this.state.status === 'starting') {
      // URL は端末のリンク（OSC 8）として出るので、そこから取る（見た目の文字は折り返されることがある）
      const url =
        this.out.match(/\x1b\]8;[^;]*;(https:\/\/[^\x07\x1b\s]+\/oauth\/authorize\?[^\x07\x1b\s]+)/)?.[1] ??
        s.match(/https:\/\/\S+\/oauth\/authorize\?\S+/)?.[0];
      if (url && /Paste\s+code/i.test(s)) this.set({ status: 'waiting', url, message: 'URL を開いて許可し、表示されたコードを貼る' });
    }
    if (this.state.status === 'checking') {
      const token = findToken(this.out, s);
      if (token) {
        this.onToken(token);
        this.set({ status: 'done', message: 'ログインした。トークンを預かった' });
        this.stop();
      } else if (/error|invalid|failed/i.test(s.slice(-400))) {
        this.set({ status: 'error', message: `うまくいかなかった。\n${tail(s)}` });
        this.stop();
      }
    }
  }

  /** 人が貼ったコードを setup-token に打ち込む */
  submit(code: string): LoginState {
    const c = code.trim();
    if (this.state.status !== 'waiting' || !this.child) throw new Error('ログインを始めていない（もう一度始めて）');
    if (!c || /[\r\n]/.test(c)) throw new Error('コードが空か、形が変');
    this.out = '';
    this.set({ status: 'checking', message: '確かめている…' });
    // コードと Enter は分けて送る。長いコードを一度に送ると貼り付けとして扱われ、一緒に送った Enter が落ちる
    const child = this.child;
    child.stdin!.write(c);
    setTimeout(() => {
      if (this.child === child) child.stdin!.write('\r');
    }, 800);
    // 答えが読み取れないまま待ち続けないように。そのときの画面の様子（トークンらしきものは伏せる）を見せて止める
    setTimeout(() => {
      if (this.state.status !== 'checking' || this.child !== child) return;
      const shown = tail(plain(this.out)) || '（何も表示されなかった）';
      console.log(`[iris] ログインの答えを読み取れなかった。画面の終わり:\n${shown}`);
      this.set({ status: 'error', message: `答えを読み取れなかった。画面の終わり:\n${shown}` });
      this.stop();
    }, 60_000);
    return this.state;
  }

  stop(): void {
    clearTimeout(this.timer);
    const child = this.child;
    this.child = undefined;
    child?.kill('SIGTERM');
  }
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

  constructor(codexHome: string, onDone: () => void) {
    this.codexHome = codexHome;
    this.onDone = onDone;
  }

  /** ログインしてあるか（`codex login status` に聞く） */
  async loggedIn(): Promise<boolean> {
    if (!fs.existsSync(path.join(this.codexHome, 'auth.json'))) return false;
    return new Promise((resolve) => {
      const c = spawn(process.execPath, [codexJs(), 'login', 'status'], { env: { ...process.env, CODEX_HOME: this.codexHome }, stdio: 'ignore' });
      c.on('exit', (code) => resolve(code === 0));
      c.on('error', () => resolve(false));
    });
  }

  async start(): Promise<LoginState> {
    this.stop();
    fs.mkdirSync(this.codexHome, { recursive: true });
    this.out = '';
    this.state = { status: 'starting', message: 'Codex を起こしている…' };
    const child = spawn(process.execPath, [codexJs(), 'login', '--device-auth'], {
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
        this.state = { status: 'done', message: 'ログインした' };
        this.onDone();
      } else {
        this.state = { status: 'error', message: `ログインが終わらないまま止まった。\n${tail(plain(this.out))}`.trim() };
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

/** 同梱の Codex の入口 */
const codexJs = () => path.join(APP_DIR, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
