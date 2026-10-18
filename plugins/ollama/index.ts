// iris のプラグイン：Ollama。
//   - Ollama の場所と、Ollama へのログイン（ollama.com のアカウント。クラウドのモデルに要る）を受け持つ
//   - 自分ではモデルを動かさない。ログインしてあれば、Claude のセッションのモデル一覧に Ollama のモデルが出る
//     （Claude Code を Ollama の口へ向けて動かす。Claude のプラグインが受け持つ）
//   - ログインは Ollama の /api/me：入っていなければ許可用の URL が返り、許可されると本人の情報が返る

import type { IrisHost, IrisPlugin, LoginState } from '../../shared/plugin.ts';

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
  throw new Error(`Ollama が答えなかった（${res.status}）`);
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
      label: 'Ollama の場所',
      placeholder: DEFAULT_OLLAMA,
      default: DEFAULT_OLLAMA,
      help: 'Ollama が動いている場所。ログインすると、Claude のセッションのモデル一覧に Ollama のモデルが出る（Claude Code を Ollama に向けて動かす）。クラウドのモデル（〜:cloud）はログインが要る。',
    },
  ],

  login: {
    loggedIn: async (host) => !!(await me(host)).user,
    state: () => state,
    start: async (host) => {
      stopPolling();
      try {
        const r = await me(host);
        if (r.user) return (state = { status: 'done', message: `${r.user} でログインしてある` });
        state = { status: 'waiting', url: r.signinUrl, message: '許可されるのを待っている' };
      } catch (e) {
        return (state = { status: 'error', message: (e as Error).message });
      }
      // 許可されたかを見に行く（10分で諦める）
      const until = Date.now() + 10 * 60_000;
      timer = setInterval(async () => {
        try {
          const r = await me(host);
          if (r.user) {
            stopPolling();
            state = { status: 'done', message: `${r.user} でログインした` };
            host.changed();
          } else if (Date.now() > until) {
            stopPolling();
            state = { status: 'error', message: '許可されないまま時間が過ぎた。もう一度始めて' };
          }
        } catch {
          // つながらない間は待つ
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
    throw new Error('Ollama のプラグインはモデルを直接動かさない（Claude のモデルとして「ollama/モデル名」を選ぶ）');
  },
};

export default plugin;
