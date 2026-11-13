// iris のプラグイン：Ollama。
//   - Ollama の場所と、Ollama へのログイン（ollama.com のアカウント。クラウドのモデルに要る）を受け持つ
//   - 自分ではモデルを動かさない。ログインしてあれば、Claude のセッションのモデル一覧に Ollama のモデルが出る
//     （Claude Code を Ollama の口へ向けて動かす。Claude のプラグインが受け持つ）
//   - ログインは Ollama の /api/me：入っていなければ許可用の URL が返り、許可されると本人の情報が返る

import fs from 'node:fs';
import path from 'node:path';
import type { IrisHost, IrisPlugin, LoginState } from '../../shared/plugin.ts';
import type { UsageSnapshot, UsageWindow } from '../../shared/types.ts';
import { clockText } from '../../shared/term.ts';

const DEFAULT_OLLAMA = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';

const baseOf = (host: IrisHost) => {
  const h = host.settings().ollamaHost || DEFAULT_OLLAMA;
  return (/^https?:\/\//.test(h) ? h : `http://${h}`).replace(/\/+$/, '');
};

/** 今のログインの様子。入っていなければ、許可用の URL */
async function me(host: IrisHost): Promise<{ user?: string; signinUrl?: string }> {
  const res = await fetch(`${baseOf(host)}/api/me`, { method: 'POST', signal: AbortSignal.timeout(8000) });
  const j: any = await res.json().catch(() => ({}));
  if (res.ok) return { user: String(j.name || j.email || 'ログイン済み') };
  if (typeof j.signin_url === 'string') return { signinUrl: j.signin_url };
  throw new Error(`Ollama から応答がありませんでした（${res.status}）`);
}

// 利用枠用の API キー（ollama.com の設定で作る）。環境変数 OLLAMA_API_KEY が先、無ければ貼ったもの
const keyFile = (host: IrisHost) => path.join(host.home, 'api-key');
const readKey = (host: IrisHost) => {
  if (process.env.OLLAMA_API_KEY) return process.env.OLLAMA_API_KEY.trim();
  try {
    return fs.readFileSync(keyFile(host), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
};

const when = (iso?: string) => {
  const d = iso ? new Date(iso) : undefined;
  if (!d || isNaN(+d)) return '?';
  return clockText(d);
};

/** 残りのクレジットを ollama.com に聞く */
async function checkUsage(host: IrisHost): Promise<UsageSnapshot | undefined | null> {
  const key = readKey(host);
  if (!key) return null; // キーが無ければ表示を消す
  const res = await fetch('https://ollama.com/api/balance', { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) return undefined;
  const j: any = await res.json();
  const pct = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
  const out: UsageSnapshot = { at: new Date().toISOString() };
  const inc = j.included;
  if (inc && Number(inc.allowance_usd) > 0) {
    const used = Number(inc.allowance_usd) - Number(inc.balance_usd);
    out.session = { percent: pct((used / Number(inc.allowance_usd)) * 100), resetsAt: when(inc.period?.until), label: '月間枠' };
  }
  const win = (w: any, label: string): UsageWindow | undefined =>
    w && typeof w.remaining_percent === 'number' ? { percent: pct(100 - w.remaining_percent), resetsAt: when(w.resets_at), label } : undefined;
  out.session ??= win(j.session, '5時間枠');
  out.week = win(j.weekly, '週間枠');
  return out.session || out.week ? out : undefined;
}

let state: LoginState = { status: 'idle' };
let timer: ReturnType<typeof setInterval> | undefined;

const stopPolling = () => {
  if (timer) clearInterval(timer);
  timer = undefined;
};

const plugin: IrisPlugin = {
  id: 'ollama',
  label: 'Ollama',
  kinds: [],
  settings: [
    {
      key: 'ollamaHost',
      label: 'Ollama のアドレス',
      placeholder: DEFAULT_OLLAMA,
      default: DEFAULT_OLLAMA,
      help: 'Ollama が動作しているアドレスです。ログインすると、Claude のセッションのモデル一覧に Ollama のモデルが表示されます。クラウドのモデル（〜:cloud）にはログインが必要です。',
    },
  ],

  checkUsage,
  usagePollMs: 5 * 60_000,

  login: {
    secret: {
      label: '使用量表示用の API キーを貼り付け',
      placeholder: 'ollama.com の API キー',
      help: 'ollama.com の設定で作成します。設定すると画面上部に Ollama の残りクレジットが表示されます（環境変数 OLLAMA_API_KEY でも設定できます）。',
    },
    async setSecret(host, value) {
      const key = value.trim();
      if (!key) return fs.rmSync(keyFile(host), { force: true });
      fs.writeFileSync(keyFile(host), key, { mode: 0o600 });
    },
    loggedIn: async (host) => !!(await me(host)).user,
    state: () => state,
    start: async (host) => {
      stopPolling();
      try {
        const r = await me(host);
        if (r.user) return (state = { status: 'done', message: `${r.user} でログイン済みです` });
        state = { status: 'waiting', url: r.signinUrl, message: '許可を待っています' };
      } catch (e) {
        return (state = { status: 'error', message: (e as Error).message });
      }
      // 許可されたかを見に行く（10分で諦める）
      const until = Date.now() + 10 * 60_000;
      let busy = false; // 前の確認が終わっていなければ飛ばす
      timer = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          const r = await me(host);
          if (r.user) {
            stopPolling();
            state = { status: 'done', message: `${r.user} でログインしました` };
            host.changed();
          } else if (Date.now() > until) {
            stopPolling();
            state = { status: 'error', message: '許可されないまま時間切れになりました。もう一度開始してください' };
          }
        } catch {
          // つながらない間は待つ
        } finally {
          busy = false;
        }
      }, 2000);
      return state;
    },
    cancel: () => {
      stopPolling();
      state = { status: 'idle' };
    },
  },

  async *run() {
    throw new Error('Ollama プラグインはモデルを直接実行できません（Claude のセッションで、種類が Ollama のモデルを選択してください）');
  },
};

export default plugin;
