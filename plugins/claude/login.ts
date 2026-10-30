// Claude プラグインのログイン：画面から Claude にログインする（Orca と同じやり方）。
//
// 同梱の Claude Code の `claude auth login --claudeai` を、アカウントのフォルダ（CLAUDE_CONFIG_DIR）を向けて動かす。
// ログインは Claude Code が自分でそのフォルダに書く（iris はトークンを読み取らない）。
//   1. Claude Code がサインインの URL を出して、コードの貼り付けを待つ → URL を画面に出す
//   2. 人がその URL で許可し、出てきたコードを画面に貼る → Claude Code の標準入力に渡す
//   3. Claude Code が終わったら、`claude auth status` でログインできたかを確かめる
// 端末（擬似端末）は要らない。ブラウザは開かせない（BROWSER を何もしないコマンドにする）。

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { LoginState } from '../../shared/plugin.ts';

/** 誰も貼らないまま放っておかれたら止める（別の端末で許可するのは時間がかかるので長め） */
const TIMEOUT_MS = 10 * 60_000;

/** 端末の飾り（色・カーソル移動など）を落とす */
const plain = (s: string) =>
  s
    .replace(/\x1b\[\d*G/g, ' ')
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?>]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '');

/** 画面の終わりの数行 */
const tail = (s: string) =>
  s
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(-8)
    .join('\n');

/** 同梱の Claude Code の場所 */
export function bundledClaude(appDir: string): string | undefined {
  const dir = path.join(appDir, 'node_modules', '@anthropic-ai');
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

/** コードを貼る形のサインインの URL（localhost に戻る形のものは使わない） */
function signInUrl(text: string): string | undefined {
  for (const m of text.matchAll(/(https:\/\/\S+)\s/g)) {
    try {
      const u = new URL(m[1]);
      if ((u.hostname === 'claude.com' || u.hostname === 'claude.ai') && u.searchParams.get('code') === 'true') return u.toString();
    } catch {
      // URL でなければ次
    }
  }
  return undefined;
}

/** ログインの様子（`claude auth status --json`） */
export interface ClaudeAuthStatus {
  loggedIn: boolean;
  email?: string;
  subscriptionType?: string;
  orgName?: string;
}

export function authStatus(claude: string, env: Record<string, string>): Promise<ClaudeAuthStatus> {
  return new Promise((resolve) => {
    let out = '';
    const c = spawn(claude, ['auth', 'status', '--json'], { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    c.stdout!.on('data', (b: Buffer) => (out += b.toString()));
    c.on('error', () => resolve({ loggedIn: false }));
    c.on('close', () => {
      try {
        const j = JSON.parse(out.slice(out.indexOf('{')));
        resolve({ loggedIn: !!j.loggedIn, email: j.email ?? j.account?.email, subscriptionType: j.subscriptionType, orgName: j.orgName });
      } catch {
        resolve({ loggedIn: false });
      }
    });
  });
}

export class ClaudeLogin {
  state: LoginState = { status: 'idle' };
  private child: ChildProcess | undefined;
  private out = '';
  private timer: NodeJS.Timeout | undefined;
  private codeSent = false;
  private claude: string;
  private env: Record<string, string>;
  private onDone: (status: ClaudeAuthStatus) => void;
  private onFail: () => void;
  private onChange: () => void;

  /**
   * @param claude 同梱の Claude Code
   * @param env Claude Code に渡す環境変数（CLAUDE_CONFIG_DIR はログインを書くアカウントのフォルダ）
   * @param onDone ログインできたら呼ぶ（ログインの様子を渡す）
   * @param onFail 止まったら呼ぶ（新しいアカウントのフォルダを片づける）
   */
  constructor(claude: string, env: Record<string, string>, onDone: (status: ClaudeAuthStatus) => void, onFail: () => void, onChange: () => void) {
    this.claude = claude;
    this.env = env;
    this.onDone = onDone;
    this.onFail = onFail;
    this.onChange = onChange;
  }

  get running(): boolean {
    return !!this.child;
  }

  async start(): Promise<LoginState> {
    this.out = '';
    this.codeSent = false;
    this.state = { status: 'starting', message: 'Claude Code を起こしている…' };
    const child = spawn(this.claude, ['auth', 'login', '--claudeai'], {
      // ブラウザは開かせない（ここには画面が無い）。URL は出力から拾う
      env: { ...this.env, BROWSER: process.platform === 'win32' ? 'cmd /c rem' : 'true', NO_COLOR: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    const read = (b: Buffer) => {
      this.out = (this.out + b.toString()).slice(-16_000);
      if (this.state.status !== 'starting') return;
      const url = signInUrl(plain(this.out));
      if (url) {
        this.state = { status: 'waiting', url, needsCode: true, message: 'URL を開いて許可し、出てきたコードを貼る' };
        this.onChange();
      }
    };
    child.stdout!.on('data', read);
    child.stderr!.on('data', read);
    child.on('error', (e) => this.fail(`Claude Code を起こせなかった: ${e.message}`));
    // 子が先に終わったあとにコードを書くと EPIPE になる。受け皿が無いとプロセスごと落ちる
    child.stdin?.on('error', () => {});
    child.on('close', (code) => {
      if (this.child !== child) return;
      this.child = undefined;
      clearTimeout(this.timer);
      if (code !== 0) {
        return this.fail(
          this.codeSent ? 'コードが受け付けられなかった。もう一度ログインを始めて。' : `ログインが終わらないまま止まった（終了コード ${code}）。\n${tail(plain(this.out))}`.trim(),
        );
      }
      // 確かめる・登録する途中の失敗（その間にアカウントが消された等）で、プロセスごと落ちないように
      authStatus(this.claude, this.env)
        .then((s) => {
          if (this.state.status === 'idle' || this.child) return; // 確かめている間に、やめた・やり直された
          if (!s.loggedIn) return this.fail('ログインが書かれていなかった。もう一度ログインを始めて。');
          this.onDone(s);
          this.state = { status: 'done', message: `ログインした${s.email ? `（${s.email}）` : ''}` };
          this.onChange();
        })
        .catch((e: Error) => this.fail(`ログインを登録できなかった: ${e.message}`));
    });
    this.timer = setTimeout(() => {
      this.stop();
      this.fail('時間内にコードが貼られなかった。もう一度ログインを始めて。');
    }, TIMEOUT_MS);
    for (let i = 0; i < 80 && this.state.status === 'starting' && this.child; i++) await new Promise((r) => setTimeout(r, 250));
    return this.state;
  }

  /** 画面から貼ってもらったコードを、Claude Code に渡す */
  submit(code: string): LoginState {
    const c = code.trim();
    if (!c) throw new Error('コードが空');
    if (!this.child || this.state.status !== 'waiting') throw new Error('ログインを待っていない（もう一度始めて）');
    this.codeSent = true;
    this.child.stdin!.write(`${c}\n`);
    this.state = { status: 'checking', url: this.state.url, needsCode: true, message: 'コードを確かめている…' };
    return this.state;
  }

  stop(): void {
    const child = this.child;
    this.child = undefined;
    clearTimeout(this.timer);
    child?.kill('SIGTERM');
  }

  private fail(message: string): void {
    this.state = { status: 'error', message };
    this.onFail();
    this.onChange();
  }
}
